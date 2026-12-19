import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

for (const root of ["frontend", "mobile/src"]) {
  test(root + " preserves overlapping calls and restores foreground presence", () => {
    const path = new URL("../../" + root + "/lib/socketManager.ts", import.meta.url);
    const js = ts.transpileModule(readFileSync(path, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports = {};
    const document = { hidden: true };
    const AppState = { currentState: "background" };
    new Function("exports", "require", "document", js)(exports, () => ({ AppState }), document);
    const manager = exports.socketManager;
    const events = [];
    manager.socket = {
      connected: true,
      emit(name, payload) {
        assert.equal(name, "presence:self-status");
        events.push(payload.status);
      },
    };
    manager.setCallActive("dm", true);
    manager.setCallActive("voice", true);
    manager.reportActivity("background");
    manager.setCallActive("dm", false);
    assert.deepEqual(events, ["online"]);
    manager.setCallActive("voice", false);
    manager.reportActivity("background");
    document.hidden = false;
    AppState.currentState = "active";
    manager.reportActivity("online");
    assert.deepEqual(events, ["online", "background", "online"]);
    manager.handlePresenceSnapshot({ onlineUserIds: ["peer"] });
    manager.handlePresenceUpdate({ userId: "peer", online: false });
    assert.equal(manager.getOnlineUserIds().has("peer"), false);
    assert.equal(manager.getPresenceStatusMap().has("peer"), false);
    let notified = 0;
    manager.presenceListeners.add(() => notified++);
    manager.handlePresenceBatch({ updates: [
      { userId: "peer", online: true, status: "dnd" },
      { userId: "other", online: true },
      { userId: "gone", online: false },
    ] });
    assert.equal(notified, 1);
    assert.equal(manager.getOnlineUserIds().has("peer"), true);
    assert.equal(manager.getOnlineUserIds().has("other"), true);
    assert.equal(manager.getPresenceStatusMap().get("peer").status, "dnd");
    manager.handlePresenceBatch({ updates: [{ userId: "peer", online: false }] });
    assert.equal(manager.getOnlineUserIds().has("peer"), false);
    manager.handlePresenceBatch({});
    assert.equal(notified, 2);
  });
}
