import { describe, expect, it } from "vitest";
import * as agentSettings from "../../src/db/agent-settings";
import * as transitions from "../../src/db/transitions";
import { testDb } from "./sqlite-d1";

const base = { owner: "Hifi-Phil", repo: "Forms-Test", agent: "made-up", setting: "schedule" as const, fallback: "6" };

describe("db/agent-settings — a repo's own values for an agent, against real SQLite", () => {
  it("set writes the value and logs old and new together; setting again updates it; null resets it", async () => {
    const db = testDb();
    await agentSettings.set(db, { ...base, value: "9", by: "octo" });
    await agentSettings.set(db, { ...base, owner: "hifi-phil", value: "0", by: "hubot" });
    expect(await agentSettings.forRepo(db, "HIFI-PHIL", "forms-test")).toMatchObject([{ owner: "hifi-phil", repo: "forms-test", agent: "made-up", setting: "schedule", value: "0", updated_by: "hubot" }]);
    await agentSettings.set(db, { ...base, value: null, by: "octo" });
    expect(await agentSettings.forRepo(db, "hifi-phil", "forms-test")).toEqual([]);
    const log = await transitions.forRepo(db, "hifi-phil", "forms-test");
    expect(log.map((r) => [r.event, JSON.parse(r.to_effect!), r.actor])).toEqual([
      ["agent_setting_changed", { agent: "made-up", setting: "schedule", from: "0", to: null, default: "6", by: "octo" }, "octo"],
      ["agent_setting_changed", { agent: "made-up", setting: "schedule", from: "9", to: "0", default: "6", by: "hubot" }, "hubot"],
      ["agent_setting_changed", { agent: "made-up", setting: "schedule", from: null, to: "9", default: "6", by: "octo" }, "octo"],
    ]);
  });

  it("scheduleHours: each repo's hour for each agent; another setting, or a value that isn't an hour, is left out", async () => {
    const db = testDb();
    await agentSettings.set(db, { ...base, value: "23", by: "x" });
    await agentSettings.set(db, { ...base, agent: "other", value: "0", by: "x" });
    await agentSettings.set(db, { ...base, agent: "broken", value: "24", by: "x" });
    db.exec("INSERT INTO agent_settings (owner, repo, agent, setting, value, updated_by) VALUES ('o', 'r', 'made-up', 'later', '5', 'x')");
    expect([...(await agentSettings.scheduleHours(db))].sort()).toEqual([
      ["hifi-phil/forms-test:made-up", 23],
      ["hifi-phil/forms-test:other", 0],
    ]);
  });

  it("parseHour: a whole hour 0 to 23, nothing else", () => {
    expect(["0", "9", "10", "23"].map(agentSettings.parseHour)).toEqual([0, 9, 10, 23]);
    for (const bad of ["", " ", "24", "-1", "6.5", "1e1", "06", "six", "6 "]) expect(agentSettings.parseHour(bad), JSON.stringify(bad)).toBeNull();
  });
});
