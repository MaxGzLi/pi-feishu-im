import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const generator = fileURLToPath(
  new URL("../skills/feishu-link-setup/scripts/generate-configs.mjs", import.meta.url),
);

const threeAgents = [
  "planner,Planner,pi-planner,ou_planner_self,planner",
  "builder,Builder,pi-builder,ou_builder_self,builder",
  "reviewer,Reviewer,pi-reviewer,ou_reviewer_self,reviewer",
];

// Every open_id below is distinct because each endpoint owns a separate Feishu
// application and applications never share an open_id for the same entity.
const views = [
  "planner:builder=ou_builder_by_planner",
  "planner:reviewer=ou_reviewer_by_planner",
  "builder:planner=ou_planner_by_builder",
  "builder:reviewer=ou_reviewer_by_builder",
  "reviewer:planner=ou_planner_by_reviewer",
  "reviewer:builder=ou_builder_by_reviewer",
];

const humanViews = [
  "planner=ou_human_by_planner",
  "builder=ou_human_by_builder",
  "reviewer=ou_human_by_reviewer",
];

function argsFor(outputDir: string): string[] {
  return [
    "--topology",
    "multi-machine",
    "--chat-id",
    "oc_team_123",
    ...threeAgents.flatMap((agent) => ["--agent", agent]),
    ...views.flatMap((view) => ["--view", view]),
    ...humanViews.flatMap((humanView) => ["--human-view", humanView]),
    "--output-dir",
    outputDir,
  ];
}

function parseJsonc(path: string): Record<string, unknown> {
  const text = readFileSync(path, "utf8").replace(/^\s*\/\/.*$/gmu, "");
  return JSON.parse(text) as Record<string, unknown>;
}

describe("N-agent setup config generator", () => {
  it("previews three agents without writing by default", () => {
    const temp = mkdtempSync(join(tmpdir(), "pi-feishu-link-generator-"));
    const outputDir = join(temp, "preview");
    try {
      const stdout = execFileSync(process.execPath, [generator, ...argsFor(outputDir)], {
        encoding: "utf8",
      });
      expect(stdout).toContain("DRY RUN — no files written.");
      expect(stdout).toContain("planner.feishu-link.jsonc (mode 600)");
      expect(stdout).toContain("builder.feishu-link.jsonc (mode 600)");
      expect(stdout).toContain("reviewer.feishu-link.jsonc (mode 600)");
      expect(stdout).toContain("pairing.public.json (mode 644)");
      expect(existsSync(outputDir)).toBe(false);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("writes one 0600 config per agent and a credential-free 0644 manifest", () => {
    const temp = mkdtempSync(join(tmpdir(), "pi-feishu-link-generator-"));
    const outputDir = join(temp, "written");
    try {
      execFileSync(process.execPath, [generator, ...argsFor(outputDir), "--write"], {
        encoding: "utf8",
      });
      expect(readdirSync(outputDir).sort()).toEqual([
        "builder.feishu-link.jsonc",
        "pairing.public.json",
        "planner.feishu-link.jsonc",
        "reviewer.feishu-link.jsonc",
      ]);

      for (const id of ["planner", "builder", "reviewer"]) {
        const endpointPath = join(outputDir, `${id}.feishu-link.jsonc`);
        expect(statSync(endpointPath).mode & 0o777).toBe(0o600);
        const endpoint = parseJsonc(endpointPath) as {
          agent: { id: string; botId: string };
          peers: Array<{ id: string; botId: string }>;
          allowlist: string[];
          allowBots: boolean;
          profile: string;
        };
        expect(endpoint.agent.id).toBe(id);
        expect(endpoint.allowBots).toBe(false);
        expect(endpoint.profile).toBe(`pi-${id}`);
        expect(endpoint.peers.map((peer) => peer.id).sort()).toEqual(
          ["planner", "builder", "reviewer"].filter((peerId) => peerId !== id).sort(),
        );

        // Every ID in this file must be the one this endpoint's own application sees.
        expect(endpoint.agent.botId).toBe(`ou_${id}_self`);
        for (const peer of endpoint.peers) expect(peer.botId).toBe(`ou_${peer.id}_by_${id}`);
        expect(endpoint.allowlist).toEqual([`ou_human_by_${id}`]);
      }

      const manifestPath = join(outputDir, "pairing.public.json");
      expect(statSync(manifestPath).mode & 0o777).toBe(0o644);
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        agents: Array<Record<string, unknown>>;
      };
      expect(manifest.agents).toHaveLength(3);
      // botId is deliberately absent: it has no single value across viewers.
      expect(manifest.agents.every((agent) => (
        JSON.stringify(Object.keys(agent).sort()) === JSON.stringify(["id", "name", "role"])
      ))).toBe(true);
      expect(JSON.stringify(manifest)).not.toMatch(/profile|allowlist|secret|token|path/iu);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("keeps the legacy two-agent flags as a dry-run compatibility path", () => {
    const stdout = execFileSync(process.execPath, [
      generator,
      "--topology", "single-machine",
      "--chat-id", "oc_legacy_123",
      "--agent-a-id", "planner",
      "--agent-a-name", "Planner",
      "--agent-a-profile", "pi-planner",
      "--agent-a-bot-id", "ou_planner_123",
      "--agent-a-role", "planner",
      "--agent-b-id", "builder",
      "--agent-b-name", "Builder",
      "--agent-b-profile", "pi-builder",
      "--agent-b-bot-id", "ou_builder_self",
      "--agent-b-role", "builder",
      "--view", "planner:builder=ou_builder_by_planner",
      "--view", "builder:planner=ou_planner_by_builder",
    ], { encoding: "utf8" });

    expect(stdout).toContain("DRY RUN — no files written.");
    expect(stdout).toContain("planner.feishu-link.jsonc");
    expect(stdout).toContain("builder.feishu-link.jsonc");
  });

  it("refuses to guess a peer open_id when a viewer pair is missing", () => {
    const temp = mkdtempSync(join(tmpdir(), "pi-feishu-link-generator-"));
    try {
      const incomplete = argsFor(join(temp, "invalid")).filter(
        (arg, index, all) => arg !== "reviewer:builder=ou_builder_by_reviewer"
          && !(arg === "--view" && all[index + 1] === "reviewer:builder=ou_builder_by_reviewer"),
      );
      expect(() => execFileSync(process.execPath, [generator, ...incomplete], {
        encoding: "utf8",
        stdio: "pipe",
      })).toThrow(/reviewer:builder/u);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("rejects one profile's open_ids reused in another endpoint's view", () => {
    const temp = mkdtempSync(join(tmpdir(), "pi-feishu-link-generator-"));
    try {
      // The classic mistake: query membership once, then paste those IDs everywhere.
      const copied = argsFor(join(temp, "invalid")).map((arg) => (
        arg === "builder:planner=ou_planner_by_builder" ? "builder:planner=ou_planner_self" : arg
      ));
      expect(() => execFileSync(process.execPath, [generator, ...copied], {
        encoding: "utf8",
        stdio: "pipe",
      })).toThrow(/appears in both the planner view/u);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("rejects a single global human allowlist", () => {
    const temp = mkdtempSync(join(tmpdir(), "pi-feishu-link-generator-"));
    try {
      const global = argsFor(join(temp, "invalid"))
        .filter((arg, index, all) => !arg.startsWith("--human-view")
          && !(all[index - 1] === "--human-view"))
        .concat(["--human-allowlist", "ou_human_by_planner"]);
      expect(() => execFileSync(process.execPath, [generator, ...global], {
        encoding: "utf8",
        stdio: "pipe",
      })).toThrow(/--human-view/u);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("rejects a peer topology that would accept requests without terminal replies", () => {
    const temp = mkdtempSync(join(tmpdir(), "pi-feishu-link-generator-"));
    try {
      expect(() => execFileSync(
        process.execPath,
        [generator, ...argsFor(join(temp, "invalid")), "--auto-reply-peers", "false"],
        { encoding: "utf8", stdio: "pipe" },
      )).toThrow();
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("rejects a message budget that cannot hold worst-case peer headers", () => {
    const temp = mkdtempSync(join(tmpdir(), "pi-feishu-link-generator-"));
    try {
      expect(() => execFileSync(
        process.execPath,
        [generator, ...argsFor(join(temp, "invalid")), "--max-message-len", "512"],
        { encoding: "utf8", stdio: "pipe" },
      )).toThrow();
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("never follows a force-overwrite symlink", () => {
    const temp = mkdtempSync(join(tmpdir(), "pi-feishu-link-generator-"));
    const outputDir = join(temp, "written");
    try {
      execFileSync(process.execPath, [generator, ...argsFor(outputDir), "--write"], {
        encoding: "utf8",
      });
      const outside = join(temp, "outside.txt");
      writeFileSync(outside, "do not overwrite", "utf8");
      const target = join(outputDir, "planner.feishu-link.jsonc");
      rmSync(target);
      symlinkSync(outside, target);

      expect(() => execFileSync(
        process.execPath,
        [generator, ...argsFor(outputDir), "--write", "--force"],
        { encoding: "utf8", stdio: "pipe" },
      )).toThrow();
      expect(readFileSync(outside, "utf8")).toBe("do not overwrite");
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
});
