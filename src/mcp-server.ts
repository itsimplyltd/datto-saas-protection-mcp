/**
 * Shared MCP server factory for Datto SaaS Protection.
 *
 * This module is **side-effect free** (importing it never starts a transport),
 * so it can be reused by every entrypoint and driven directly from tests.
 * All tools are exposed upfront for universal MCP client compatibility. A
 * fresh server is created per request (for credential isolation in HTTP mode).
 *
 * Every tool maps onto a route that exists in Datto's published REST API
 * contract, or is a clearly-labelled reshaping of one that does — see
 * src/datto-api.ts and src/derived.ts. Datto's SaaS Protection surface is
 * read-only apart from a bulk seat-licensing call, which this server does not
 * expose; there is no restore API, so there are no restore tools.
 */

import { wrapUntrustedContent } from "./utils/untrusted-content.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { elicitSelection } from "./utils/elicitation.js";
import { SEAT_TYPES, isSeatListingUnavailable, type DattoSaasApi } from "./datto-api.js";
import { deriveCustomers, deriveLicenseUsage, degradedSeatListing, findSeat, matchesCustomer } from "./derived.js";
import { summariseBackupReport } from "./backup-report-summary.js";
import {
  createClient,
  getCredentials,
  type DattoSaasCredentials,
} from "./credentials.js";
import {
  MCP_APP_RESOURCE_MIME,
  CARD_MODEL_NOTE,
  SEAT_CARD_META,
  SEAT_CARD_RESOURCE_URI,
  applyBrandInjection,
  buildSeatCard,
  resolveBrandFromEnv,
} from "./seat-card.js";
import { SEAT_CARD_HTML } from "./generated/seat-card-html.js";

/** Every tool takes the customer id Datto actually keys its routes on. */
const SAAS_CUSTOMER_ID_PROPERTY = {
  type: ["string", "number"],
  description:
    "Datto SaaS Protection customer id (the numeric `saasCustomerId` from datto_saas_list_clients or datto_saas_list_domains)",
} as const;

// ---------------------------------------------------------------------------
// Server factory — fresh server per request (stateless HTTP mode)
// ---------------------------------------------------------------------------

export function createMcpServer(credentialOverrides?: DattoSaasCredentials): Server {
  const server = new Server(
    {
      name: "datto-saas-protection-mcp",
      version: "0.0.0",
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    }
  );

  // The caller owns binding this server into server-ref.ts's scope now
  // (bindServerRef for stdio's single session, runWithServerRef wrapping
  // the whole per-request chain for HTTP) — createMcpServer() stays
  // side-effect-free with respect to server-ref.

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: [
        {
          name: "datto_saas_list_clients",
          description:
            "List the customer organizations protected by Datto SaaS Protection, with their domains and seats used. Derived from GET /v1/saas/domains — Datto has no separate customers endpoint.",
          inputSchema: {
            type: "object",
            properties: {},
          },
        },
        {
          name: "datto_saas_list_domains",
          description:
            "List protected domains (GET /v1/saas/domains). Returns every domain the API key can see, each with its saasCustomerId, product type, subscription and 24h backup stats. Optionally narrow to one customer.",
          inputSchema: {
            type: "object",
            properties: {
              saasCustomerId: SAAS_CUSTOMER_ID_PROPERTY,
            },
          },
        },
        {
          name: "datto_saas_list_seats",
          description:
            "List a customer's seats — mailboxes, sites, teams and drives (GET /v1/saas/{saasCustomerId}/seats). Seats are customer-scoped, not domain-scoped." +
            " For large customers Datto cannot list seats in time; the result is then a seat count from the domain record with seatDetail null and a note explaining why.",
          inputSchema: {
            type: "object",
            properties: {
              saasCustomerId: SAAS_CUSTOMER_ID_PROPERTY,
              seatType: {
                type: "array",
                description: "Optional seat types to filter by.",
                items: { type: "string", enum: [...SEAT_TYPES] },
              },
            },
            required: ["saasCustomerId"],
          },
        },
        {
          name: "datto_saas_get_seat",
          description:
            "Get one seat by its mainId (usually an email address) or remoteId. Datto has no single-seat route, so this filters the customer's seat list.",
          _meta: SEAT_CARD_META,
          inputSchema: {
            type: "object",
            properties: {
              saasCustomerId: SAAS_CUSTOMER_ID_PROPERTY,
              seatId: {
                type: "string",
                description: "The seat's mainId (e.g. user@contoso.com) or remoteId",
              },
            },
            required: ["saasCustomerId", "seatId"],
          },
        },
        {
          name: "datto_saas_get_backup_report",
          description:
            "Get a customer's backup and storage report (GET /v1/saas/{saasCustomerId}/applications) — per-app (Exchange/OneDrive/SharePoint/Teams) counts of services backed up each day, plus bytes used. " +
            "Datto's API has NO per-user or per-mailbox last-backup date — backup posture is reported per app per customer, not per seat. " +
            "The result opens with an attention list (apps with a missed backup, a stale last-fully-protected time, or uningested services) followed by the per-app summary; the raw Datto report is included under `report`.",
          inputSchema: {
            type: "object",
            properties: {
              saasCustomerId: SAAS_CUSTOMER_ID_PROPERTY,
              daysUntil: {
                type: "number",
                description: "Days of history the report should cover (optional)",
              },
            },
            required: ["saasCustomerId"],
          },
        },
        {
          name: "datto_saas_get_license_usage",
          description:
            "Seats used per customer, broken down by subscription, product type and retention. Derived from GET /v1/saas/domains — Datto publishes seats used, not seats purchased.",
          inputSchema: {
            type: "object",
            properties: {
              saasCustomerId: SAAS_CUSTOMER_ID_PROPERTY,
            },
          },
        },
      ],
    };
  });

  // MCP Apps (SEP-1865): the ui:// seat card is static HTML embedded at
  // build time (src/generated/seat-card-html.ts), so it serves identically
  // from stdio and Node HTTP without touching the filesystem.
  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    return {
      resources: [
        {
          uri: SEAT_CARD_RESOURCE_URI,
          name: "Datto SaaS Protection Seat Card",
          description:
            "Interactive MCP Apps card rendering a protected seat's status",
          mimeType: MCP_APP_RESOURCE_MIME,
        },
      ],
    };
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const { uri } = request.params;
    if (uri !== SEAT_CARD_RESOURCE_URI) {
      throw new Error(`Unknown resource: ${uri}`);
    }
    return {
      contents: [
        {
          uri,
          mimeType: MCP_APP_RESOURCE_MIME,
          // The card ships neutral; operators brand it at serve time via
          // MCP_BRAND_* env vars (no vars = HTML served unchanged).
          text: applyBrandInjection(SEAT_CARD_HTML, resolveBrandFromEnv()),
        },
      ],
    };
  });

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  function json(value: unknown) {
    return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
  }

  function failure(message: string) {
    return { content: [{ type: "text" as const, text: message }], isError: true };
  }

  /**
   * `undefined`, `null` and `""` all mean "no filter supplied" - matching
   * resolveSaasCustomerId's normalization above. A plain `=== undefined`
   * check here used to let `null` or `""` (which an LLM caller can easily
   * produce) filter every record out instead of returning everything.
   */
  function hasCustomerId(value: string | number | null | undefined): value is string | number {
    return value !== undefined && value !== null && value !== "";
  }

  /**
   * Resolve the customer to act on, prompting from the real domain list when
   * the caller didn't supply one.
   */
  async function resolveSaasCustomerId(
    api: DattoSaasApi,
    provided?: string | number
  ): Promise<string | number | null> {
    if (provided !== undefined && provided !== null && provided !== "") return provided;

    // api.listDomains() errors (bad credentials, a timeout) propagate to the
    // outer catch and surface as themselves - swallowing them here used to
    // turn a 401 or a timeout into the misleading "saasCustomerId is
    // required." Only elicitSelection()'s own failure (a client with no
    // elicitation support) is caught, and only that returns null.
    const customers = deriveCustomers(await api.listDomains());
    if (customers.length === 0) return null;
    if (customers.length === 1) return customers[0].saasCustomerId;
    try {
      return await elicitSelection(
        "Select a SaaS Protection customer:",
        "saasCustomerId",
        customers.slice(0, 25).map((c) => ({
          value: String(c.saasCustomerId),
          label: c.saasCustomerName
            ? `${c.saasCustomerName} (${c.saasCustomerId})`
            : String(c.saasCustomerId),
        }))
      );
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Tool call handler
  // -------------------------------------------------------------------------

  // WRAPPED AT THE OUTERMOST POINT, deliberately. Results are returned from
  // a dozen places inside the switch below, so marking each one would miss
  // any tool added later - and the tool most likely to be added later is
  // another read over client-authored directory data. One choke point here
  // cannot be forgotten. See utils/untrusted-content.ts for which tools are
  // marked and why the rest are not.
  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    handleAndMark(request));

  type ToolResult = { content: Array<{ type: string; text?: string }>; isError?: boolean };

  // Results that carry a `_card`, recorded by identity so no extra field ever
  // reaches the wire. The note is appended AFTER markUntrusted so it sits
  // outside the data wrapper (markUntrusted wraps every text block it sees).
  const cardResults = new WeakSet<object>();

  async function handleAndMark(
    request: Parameters<typeof handleToolCall>[0],
  ): Promise<ToolResult> {
    const raw = await handleToolCall(request);
    const marked = markUntrusted(request.params.name, raw);
    if (marked.isError || !cardResults.has(raw)) return marked;
    return {
      ...marked,
      content: [...marked.content, { type: 'text', text: CARD_MODEL_NOTE }],
    };
  }

  function markUntrusted(toolName: string, result: ToolResult): ToolResult {
    // Errors are ours, not the upstream payload - wrapping them would put a
    // data boundary around our own message and say nothing true.
    if (result?.isError) return result;
    return {
      ...result,
      content: (result?.content ?? []).map((block) =>
        block?.type === 'text' && typeof block.text === 'string'
          ? { ...block, text: wrapUntrustedContent(toolName, block.text) }
          : block),
    };
  }

  async function handleToolCall(
    request: { params: { name: string; arguments?: Record<string, unknown> } },
  ): Promise<ToolResult> {
    const { name, arguments: args } = request.params;
    const creds = credentialOverrides ?? getCredentials();

    if (!creds) {
      return failure(
        "Error: No API credentials provided. Please configure DATTO_SAAS_PUBLIC_KEY + DATTO_SAAS_SECRET_KEY environment variables, or pass them as gateway headers."
      );
    }

    const api = createClient(creds);

    try {
      switch (name) {
        case "datto_saas_list_clients": {
          return json(deriveCustomers(await api.listDomains()));
        }

        case "datto_saas_list_domains": {
          const { saasCustomerId } = (args ?? {}) as { saasCustomerId?: string | number | null };
          const domains = await api.listDomains();
          if (!hasCustomerId(saasCustomerId)) return json(domains);
          return json(domains.filter((d) => matchesCustomer(d, saasCustomerId)));
        }

        case "datto_saas_list_seats": {
          const params = (args ?? {}) as {
            saasCustomerId?: string | number;
            seatType?: string[];
          };
          const saasCustomerId = await resolveSaasCustomerId(api, params.saasCustomerId);
          if (saasCustomerId === null) return failure("Error: saasCustomerId is required.");

          try {
            return json(await api.listSeats(saasCustomerId, { seatType: params.seatType }));
          } catch (error) {
            // Anything but "Datto could not list them in time" is a real
            // failure, and goes to the outer catch as itself.
            if (!isSeatListingUnavailable(error)) throw error;

            const listing = degradedSeatListing(
              await api.listDomains(),
              saasCustomerId,
              (params.seatType?.length ?? 0) > 0
            );
            if (listing.domains.length === 0) {
              return failure(
                `Error: Datto's seats endpoint timed out for customer ${saasCustomerId}, ` +
                  "and no domain record for that customer was found to fall back on."
              );
            }
            return json(listing);
          }
        }

        case "datto_saas_get_seat": {
          const { saasCustomerId, seatId } = (args ?? {}) as {
            saasCustomerId?: string | number;
            seatId?: string;
          };
          if (!seatId) return failure("Error: seatId is required.");
          const customerId = await resolveSaasCustomerId(api, saasCustomerId);
          if (customerId === null) return failure("Error: saasCustomerId is required.");

          let seats;
          try {
            seats = await api.listSeats(customerId);
          } catch (error) {
            // Same Datto edge limit datto_saas_list_seats degrades on — but
            // there is no count that answers "show me this seat", so this is
            // a clear failure rather than a degraded success.
            if (!isSeatListingUnavailable(error)) throw error;
            return failure(
              `Error: Datto cannot list seats for customer ${customerId} in time ` +
                "(its seats endpoint times out above ~25-40 seats), so looking up a " +
                "single seat is unavailable for this customer. datto_saas_list_seats " +
                "still returns the customer's seat count."
            );
          }
          const seat = findSeat(seats, seatId);
          if (!seat) {
            return failure(
              `Seat not found: no seat with mainId or remoteId "${seatId}" under customer ${customerId}.`
            );
          }
          // MCP Apps: attach the normalized payload the ui:// seat card
          // renders from. Best-effort — any failure just means no UI surface,
          // never a failed tool result.
          const card = buildSeatCard(seat);
          const seatResult = json(card ? { ...seat, _card: card } : seat);
          if (card) cardResults.add(seatResult);
          return seatResult;
        }

        case "datto_saas_get_backup_report": {
          const params = (args ?? {}) as {
            saasCustomerId?: string | number;
            daysUntil?: number;
          };
          const saasCustomerId = await resolveSaasCustomerId(api, params.saasCustomerId);
          if (saasCustomerId === null) return failure("Error: saasCustomerId is required.");
          const report = await api.getBackupReport(saasCustomerId, {
            daysUntil: params.daysUntil,
          });
          // Attention list first, then the per-app summary — so "7 of 81
          // mailboxes were not backed up in the last day" is obvious at a
          // glance. `report` keeps the untouched Datto response so nothing
          // that reads this tool's raw output today breaks.
          const customers = summariseBackupReport(report);
          const attention = customers.flatMap((customer) =>
            customer.attention.map((entry) => `${entry.app}: ${entry.reason}`)
          );
          return json({ attention, customers, report });
        }

        case "datto_saas_get_license_usage": {
          const { saasCustomerId } = (args ?? {}) as { saasCustomerId?: string | number | null };
          const domains = await api.listDomains();
          const scoped = hasCustomerId(saasCustomerId)
            ? domains.filter((d) => matchesCustomer(d, saasCustomerId))
            : domains;
          return json(deriveLicenseUsage(scoped));
        }

        default:
          return failure(`Unknown tool: ${name}`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return failure(`Error: ${message}`);
    }
  }

  return server;
}
