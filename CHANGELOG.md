# Changelog

## Unreleased

### 0.5.1

- Start authorized MCP inventory checks with the desktop runtime and refresh changed inventories in the background.
- Show basic startup and tool-check health in Conductor Settings with manual refresh and retry controls.

- Discover larger and paginated MCP inventories without silently losing tools, and report incomplete inventories and server access failures.
- Recover transient inventory failures and expired sessions safely while preserving Conductor authorization, schema review, and uncertain-write protections.
- Show MCP inventory readiness and refresh information in Settings and retain tool metadata and privacy-safe diagnostics.
- Discover and execute authorized MCP tools, resources, and prompts through Conductor's shared registry and execution lifecycle.
- Revalidate model grants, operation permissions, and definitions at dispatch, and fence uncertain consequential effects for review.

## 0.5.0

- Connect remote and local MCP servers under Settings and discover their tools, resources, and prompts from ordinary chat.
- Manage encrypted MCP tokens, API keys, header and environment secrets, and OAuth connections.
- Review tool effects and authorize MCP for selected models and proactive jobs. Consequential operations use Aria’s existing approval and recovery controls.
