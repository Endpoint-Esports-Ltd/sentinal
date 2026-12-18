import { describe, it, expect } from "bun:test";
import { normalizeRemoteUrl, isLocalRemote } from "./portable-id-normalize.js";

const GH = "github.com/endpoint-esports-ltd/sentinal";

describe("normalizeRemoteUrl", () => {
  const rows: Array<[string, string | null]> = [
    // GitHub — every common form collapses to one string
    ["git@github.com:Endpoint-Esports-Ltd/sentinal.git", GH],
    ["git@github.com:Endpoint-Esports-Ltd/sentinal", GH],
    ["https://github.com/Endpoint-Esports-Ltd/sentinal.git", GH],
    ["https://github.com/endpoint-esports-ltd/sentinal", GH],
    ["https://github.com/endpoint-esports-ltd/sentinal/", GH],
    ["https://github.com/endpoint-esports-ltd/sentinal.git/", GH],
    ["https://user:tok@GitHub.com:443/endpoint-esports-ltd/sentinal/", GH],
    [
      "https://x-access-token:ghp_abc@github.com/endpoint-esports-ltd/sentinal.git",
      GH,
    ],
    ["http://github.com:80/endpoint-esports-ltd/sentinal", GH],
    ["ssh://git@github.com/endpoint-esports-ltd/sentinal.git", GH],
    ["ssh://git@github.com:22/endpoint-esports-ltd/sentinal.git", GH],
    ["git+ssh://git@github.com/endpoint-esports-ltd/sentinal.git", GH],
    ["ssh+git://git@github.com/endpoint-esports-ltd/sentinal.git", GH],
    ["git://github.com/endpoint-esports-ltd/sentinal.git", GH],
    ["git://github.com:9418/endpoint-esports-ltd/sentinal.git", GH],
    ["  git@github.com:Endpoint-Esports-Ltd/sentinal.git  ", GH],
    ["github.com:endpoint-esports-ltd/sentinal.git", GH],
    // GitLab nested groups
    [
      "git@gitlab.com:group/sub/deeper/repo.git",
      "gitlab.com/group/sub/deeper/repo",
    ],
    [
      "https://gitlab.com/Group/Sub/Deeper/Repo.git",
      "gitlab.com/group/sub/deeper/repo",
    ],
    [
      "ssh://git@gitlab.com/group/sub/deeper/repo.git",
      "gitlab.com/group/sub/deeper/repo",
    ],
    // Bitbucket
    ["git@bitbucket.org:team/proj.git", "bitbucket.org/team/proj"],
    ["https://someone@bitbucket.org/team/proj.git", "bitbucket.org/team/proj"],
    // Self-hosted: ALL ports are stripped (coordinator change a) — a port
    // never identifies a repository.
    ["ssh://git@git.corp.example:2222/g/r.git", "git.corp.example/g/r"],
    ["https://git.corp.example:8443/g/r.git", "git.corp.example/g/r"],
    ["https://git.corp.example/g/r", "git.corp.example/g/r"],
    ["git@git.corp.example:g/r.git", "git.corp.example/g/r"],
    ["gitea@10.0.0.5:Team/App.git", "10.0.0.5/team/app"],
    ["https://[::1]:3000/a/b.git", "[::1]/a/b"],
    // ~user paths keep the tilde
    ["ssh://git@host.example/~alice/repo.git", "host.example/~alice/repo"],
    // Local forms normalize to their path
    ["file:///srv/git/Repo.git", "/srv/git/repo"],
    ["file://localhost/srv/git/repo.git", "/srv/git/repo"],
    ["/srv/git/repo.git/", "/srv/git/repo"],
    ["C:\\Repos\\App.git", "c:/repos/app"],
    ["C:/Repos/App", "c:/repos/app"],
    ["../sibling.git", "../sibling"],
    // Unusable
    ["", null],
    ["   ", null],
    ["https://", null],
    ["git@github.com:", null],
    [".git", null],
  ];

  for (const [input, expected] of rows) {
    it(`should normalize ${JSON.stringify(input)} to ${JSON.stringify(expected)}`, () => {
      expect(normalizeRemoteUrl(input)).toBe(expected);
    });
  }

  it("should treat ssh on a custom port, https and scp forms as one repository", () => {
    const forms = [
      "ssh://git@host:2222/g/r.git",
      "https://host/g/r",
      "git@host:g/r.git",
    ];
    const out = forms.map((f) => normalizeRemoteUrl(f));
    expect(new Set(out).size).toBe(1);
    expect(out[0]).toBe("host/g/r");
  });

  it("should never leak credentials into the output", () => {
    const out =
      normalizeRemoteUrl("https://bob:s3cr3t@github.com/o/r.git") ?? "";
    expect(out).not.toContain("bob");
    expect(out).not.toContain("s3cr3t");
  });

  it("should strip credentials from malformed scp and https forms too", () => {
    expect(normalizeRemoteUrl("user:pass@host.example:g/r.git")).toBe(
      "host.example/g/r",
    );
    const out = normalizeRemoteUrl("https://u:pa/ss@host.example/g/r.git");
    expect(out).toBe("host.example/g/r");
    expect(out).not.toContain("ss@");
  });

  it("should return null for non-string input", () => {
    expect(normalizeRemoteUrl(undefined as unknown as string)).toBeNull();
  });
});

describe("isLocalRemote", () => {
  const rows: Array<[string, boolean]> = [
    ["file:///srv/git/repo.git", true],
    ["/srv/git/repo.git", true],
    ["./repo", true],
    ["../repo.git", true],
    ["~/repos/x.git", true],
    ["C:\\Repos\\App.git", true],
    ["C:/Repos/App", true],
    ["git@github.com:o/r.git", false],
    ["https://github.com/o/r.git", false],
    ["ssh://git@host:2222/o/r", false],
    ["git://host/o/r", false],
  ];
  for (const [input, expected] of rows) {
    it(`should classify ${JSON.stringify(input)} as local=${expected}`, () => {
      expect(isLocalRemote(input)).toBe(expected);
    });
  }
});
