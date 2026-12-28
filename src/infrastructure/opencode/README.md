# OpenCode infrastructure adapter

Translate OpenCode SDK hooks, events, messages, tool parts, session/task identifiers, cancellation, and resume behavior into application commands and observations.

SDK types must not cross into domain or application modules. Adapter behavior is added only after host semantics are verified against the pinned SDK version.
