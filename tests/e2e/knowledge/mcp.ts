// A job's MCP connection: `sentinal mcp-server` over stdio, spawned with the
// job's env AND cwd = the job's checkout. The shared harness client
// (../harness/mcp-client.ts) inherits the test process's cwd — the sentinal
// repo — which would make the job's sidecar treat the real repository as its
// launch project and resolve it against the test servers.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export interface McpTextResult {
  text: string;
  isError: boolean;
}

export class JobMcp {
  private client: Client | null = null;
  private transport: StdioClientTransport | null = null;

  constructor(
    private readonly entry: string[],
    private readonly env: Record<string, string | undefined>,
    private readonly cwd: string,
  ) {}

  get pid(): number | null {
    return this.transport?.pid ?? null;
  }

  async connect(): Promise<void> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.env)) {
      if (typeof v === "string") env[k] = v;
    }
    const [command, ...args] = this.entry;
    this.transport = new StdioClientTransport({
      command: command!,
      args: [...args, "mcp-server"],
      env,
      cwd: this.cwd,
      stderr: "pipe",
    });
    this.client = new Client({ name: "sentinal-e2e-knowledge", version: "0" });
    await this.client.connect(this.transport);
  }

  async call(
    name: string,
    args: Record<string, unknown>,
  ): Promise<McpTextResult> {
    if (!this.client) throw new Error("JobMcp not connected");
    const r = (await this.client.callTool({ name, arguments: args })) as {
      content?: Array<{ text?: string }>;
      isError?: boolean;
    };
    return {
      text: (r.content ?? []).map((p) => p.text ?? "").join("\n"),
      isError: r.isError === true,
    };
  }

  async close(): Promise<void> {
    try {
      await this.client?.close();
    } catch {
      /* best effort */
    }
    try {
      await this.transport?.close();
    } catch {
      /* best effort */
    }
    this.client = null;
    this.transport = null;
  }
}
