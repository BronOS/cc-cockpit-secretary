# Server list (0.2.0): accepted leftovers

Found by the codex reviews of the server list (sol/high, four rounds); accepted for the release.

- A server removed while the key's last read is out can still get that one request, with its own key (never another
  server's). No ordering of awaits closes it short of a lock shared with Save.
- A gateway that echoes the bearer key into a completion's `summary` or `reason` puts it on the page (Test) and in
  the decision log. Redacting the stored key from model text would close it.
- Keys are tied to the origin, not the path: two servers behind one gateway (`/team-a/v1`, `/team-b/v1`) share
  what a key may reach. Since 0.1.0; the README says so.
- With one server, the saved-corrections eval tag ignores the URL path (`/v1` to `/v2` on the same origin and
  model does not re-check the corrections).
- Test on an edited keyed row does not probe the new origin unauthenticated; save first.
