# MCP in Aria

Aria uses the Model Context Protocol to access tools, resources, resource templates, and prompts from servers you configure. The primary model can find a relevant MCP operation from ordinary chat and combine it with tools such as calculation, web retrieval, and Aria Connect. Automatic discovery runs when the model searches capabilities. Aria opens MCP connections on demand and keeps ordinary chat available when a server is offline.

## Connect a server

1. Open **Settings → Capabilities → MCP Servers → Add server**. Enter the server URL, transport, and authentication method. Usual remote servers use **Streamable HTTP**. Select **Legacy HTTP + SSE** for a server that advertises an SSE endpoint.
2. Select a saved credential or enter a bearer token or API key. Use **Credentials & Tokens** to add or rotate secrets for custom headers and local environment variables. To use OAuth, choose **Save and connect** and sign in through your system browser.
3. Test the connection, then open **Tools, resources and prompts** to review the inventory. Inspect argument and result schemas. Mark a tool **Reviewed read** only if you have confirmed from a trusted source that it leaves external state unchanged.
4. Choose **Authorize primary model**. Review the tool policy and explicitly authorize a delegate if you want that model to use the server. Return to chat and ask for the task in your own words.

The connection status reports the server handshake. Chat discovery also requires a grant for the active model. The server card shows when that grant is missing and reports inventory failures even when the handshake succeeded. An HTTP 403 indicates that the endpoint or its upstream gateway denied the request.

A tool classified as **Requires approval** is available under **Ask before writes**. Review the exact arguments and destination before allowing it. A server's read-only annotation is a hint. The **Reviewed reads only** policy admits reviewed operations and the **Deny access** policy blocks all model calls. A Settings tool test uses the same policy and validation as a chat invocation.

## Configuration examples

An unauthenticated public server uses Streamable HTTP, HTTPS, and **None** under Authentication. For example, a server operated by your organization could listen at `https://tools.example.com/mcp`.

An authenticated server uses the endpoint and credential type its administrator specifies. For a bearer server at `https://tools.example.com/mcp`, select **Bearer token** and paste the token into the masked field. API-key and custom-header configurations use secret references. The **Credentials & Tokens** page shows the credential record and associated services. Rotation revokes affected grants so you can review the new credential's access.

A local stdio configuration selects the actual executable and passes an argument array. For example, select the absolute path to your Node executable and add `["/absolute/path/to/mcp-server.js"]` in **Advanced settings → Arguments**. Add secrets as environment credential references, such as `[{"name":"SERVER_TOKEN","credential":"<credential ID>"}]`. Copy the ID from the credential's detail row. On Windows select an `.exe` file. Protocol detection can start the approved executable before opening the long-lived connection. Local MCP processes run with your account permissions and receive a limited process environment.

Public endpoints require HTTPS. Review the exact endpoint and address before approving a loopback or private LAN server. Private LAN credentials require HTTPS. Aria checks address bindings on connection and refuses a private endpoint whose approved address changes.

Exported JSON contains server configuration and local credential references. Aria omits secret values, local launch arguments, and permission grants. Imported configurations start disabled. Review the imported endpoint or executable and reselect the credentials and arguments you intend to use.

## Execution and recovery

Electron main owns transport sessions and encrypts credentials through the OS-backed store. The managed API receives bounded inventories and results through the existing private port. Configured permissions are checked again at dispatch. Configuration changes revoke old definitions and grants. When a tool definition changes, review its effect again. Aria handles modern stateless and older initialized sessions according to the protocol revision it negotiates.

MCP definitions are deferred capabilities in the shared tool registry and execute through Conductor, not a separate agent. Inventory discovery follows cursors and keeps up to 1,024 definitions per server across tools, resources and prompts, with at most 64 pages per kind. If the server exceeds a limit, repeats a cursor, or supplies unusable definitions, Settings and capability discovery report an incomplete inventory. Narrow the server-side authorization scope or use a smaller inventory. Definition revisions include schemas and annotations, but read-only hints never replace user review. Transient inventory errors get one bounded retry; an expired session is reconnected during discovery only when no operation is active. Dispatched consequential operations are never replayed automatically.

Settings distinguishes transport connection from inventory readiness and shows the last refresh and any actionable failure. An authenticated connection confirms neither a model grant nor permission for every server operation. Server scopes control which tools are listed; resource restrictions and authorization remain enforced by the server at execution.

MCP content is external evidence. Private results are scoped to the authorized model and server and excluded from later turns' automatic transcript context. Live Voice uses public-result servers so it can speak the result through the configured voice provider. Tool-capable chat delegates require their own server grant. Managed programs can call reviewed reads from public-result servers. An Agenda task or automation runs only the exact MCP operations reviewed in its job scope. A consequential job action also needs one-use approval for the exact payload.

When cancellation or a connection failure interrupts a dispatched write, activity reports an uncertain outcome. Check the target system before retrying. Use **Recent activity and diagnostics** on the server card to see connection and operation states. Aria records identifiers and timings and excludes request arguments, response bodies, credentials, and raw transport messages from diagnostics.

OAuth uses a system-browser flow with state, PKCE, a loopback callback, and issuer and resource checking. The current desktop flow requires a server that supports native dynamic client registration and keeps authorization, registration, and token endpoints on the issuer origin. Servers requiring a private pre-registered client, client-secret configuration, or a different token endpoint origin use a supported API token configuration where the server provides one.

## Verification

Run `pnpm --filter @aria/desktop exec vitest run tests/mcp.test.ts` for the desktop transport and permission fixtures. Run `pnpm --filter @aria/desktop test:electron --grep MCP` against a built desktop for Settings and chat verification. Set `ARIA_TEST_MANADEV_MCP_TOKEN` to an authorized fixture token to opt into the read-only ManaDev inventory test. The default suite uses local services and does not contact ManaDev.
