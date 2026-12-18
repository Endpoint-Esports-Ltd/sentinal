/**
 * Test fixture for the `sentinal knowledge` command tests: deps pointing the
 * implicit `env` server at a fake knowledge server, with the store under the
 * test's temp home and the project id pinned. Tests only.
 */
import { join } from "node:path";
import type { PortableProjectId } from "../../../project/portable-id.js";
import type { fakeServer } from "../../../knowledge/client/fake-server.js";
import { PID_A } from "../../../knowledge/server/testing/app-fixture.js";
import type { CliDeps } from "./context.js";

export function cliTestDeps(
  home: string,
  cwd: string,
  server: Awaited<ReturnType<typeof fakeServer>>,
  token = "alice",
): CliDeps {
  return {
    env: {
      SENTINAL_HOME: home,
      SENTINAL_KNOWLEDGE_URL: "http://127.0.0.1:9",
      SENTINAL_KNOWLEDGE_TOKEN: token,
    },
    cwd,
    dbPath: join(home, "memory.db"),
    fetch: server.fetch,
    sleep: async () => {},
    homedir: () => home,
    projectKey: (c) => c,
    portableId: () =>
      ({
        id: PID_A,
        source: "origin",
        displayName: "github.com/org/repo",
        portable: true,
        forkAmbiguous: false,
        idFile: "absent",
        warnings: [],
      }) as PortableProjectId,
  };
}
