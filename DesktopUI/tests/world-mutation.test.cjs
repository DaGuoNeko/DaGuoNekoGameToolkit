const { test } = require("node:test");
const assert = require("node:assert/strict");
const { assertWorldMutation } = require("../electron/domains/worlds/world-mutation.cjs");

function fixture() {
  const game = "C:\\dgn-fixture\\Minecraft.Windows.exe";
  const workers = [1, 2].map((n) => ({
    session: {
      running: true, startedAt: new Date(1000).toISOString(), isolationRoot: "fixture", actualWorldPath: "C:/saves/world" + n,
      worldId: "world" + n,
      storageMode: "isolated",
      pid: 100 + n,
      bridgeRegistrationId: "reg" + n,
    },
    observedGame: { registrationId: "reg"+n, pid: 200+n, observedAt: 2000 },
    sourceSnapshot: { config: { game_executable_path: game } },
  }));
  const sessions = {
    workers,
    bridge: {
      snapshot: () => ({
        sessions: workers.map((w, i) => ({
          connected: true,
          registrationId: w.session.bridgeRegistrationId,
          mcdkPid: w.session.pid,
          minecraftPid: 201 + i,
        })),
      }),
    },
  };
  const processes = [201, 202].map((pid) => ({ pid, path: game, parentPid: pid-100, createdMs: 1500 }));
  return {
    sessions,
    processes,
    inventory: { conflicts: async () => processes },
  };
}

test("world mutation permits other isolated hosts but rejects any active target", async () => {
  const { sessions, inventory } = fixture();
  await assertWorldMutation(sessions, inventory, ["idle"]);
  await assert.rejects(
    assertWorldMutation(sessions, inventory, ["idle", "world2"]),
    /正在运行/,
  );
  sessions.workers[1].session.running = false;
  inventory.conflicts = async () => [
    { pid: 201, parentPid: 101, createdMs: 1500, path: "C:\\dgn-fixture\\Minecraft.Windows.exe" },
  ];
  await assertWorldMutation(sessions, inventory, ["world2"]);
});

test("world mutation retains shared/menu and unknown process protection", async () => {
  const { sessions, inventory, processes } = fixture();
  sessions.workers[0].session.storageMode = "shared";
  await assert.rejects(
    assertWorldMutation(sessions, inventory, ["idle"]),
    /共享模式/,
  );
  sessions.workers[0].session.storageMode = "isolated";
  processes.push({ pid: 999, path: processes[0].path });
  await assert.rejects(
    assertWorldMutation(sessions, inventory, ["idle"]),
    /未由当前工具箱/,
  );
  processes.pop();
  processes[0].path = "C:\\another\\Minecraft.Windows.exe";
  await assert.rejects(
    assertWorldMutation(sessions, inventory, ["idle"]),
    /未由当前工具箱/,
  );
});

test("unrelated lifecycle paths allow recycle but cannot bypass unverified games", async () => {
  const {sessions, inventory, processes} = fixture();
  const r = { operation:"recycle", source:"C:/saves/B", target:"C:/saves/.trash/B" };
  sessions.starting = true;
  sessions.startingWorld = {worldId:"a", actualWorldPath:"C:/saves/A"};
  await assertWorldMutation(sessions,inventory,["b"],r);
  await assert.rejects(assertWorldMutation(sessions,inventory,["b"],{...r,source:"C:/saves/A/db"}), /重叠/);
  sessions.starting = false;
  sessions.stopping = true;
  sessions.workers[0].stopping = true;
  await assertWorldMutation(sessions,inventory,["b"],r);
  processes.push({pid:900});
  await assert.rejects(assertWorldMutation(sessions,inventory,["b"],{...r,lease:{worldLockHeld:true}}), {blockingPid:900});
});

test("removing a linked registration still protects any active shared physical target",async()=>{
  const {sessions, inventory}=fixture();
  const registration = {operation:"purge",registrationOnly:true,source:"C:/registry/b",target:"C:/registry/b",linkedPath:"C:/saves/world1"};
  await assert.rejects(assertWorldMutation(sessions,inventory,["b"],registration), /重叠/);
  await assertWorldMutation(sessions,inventory,["b"],{...registration,linkedPath:"C:/saves/other"});
});

test("world mutation rechecks lifecycle after asynchronous process inventory", async () => {
  const { sessions, inventory } = fixture();
  inventory.conflicts = async () => {
    sessions.starting = true;
    return [];
  };
  await assert.rejects(
    assertWorldMutation(sessions, inventory, ["idle"]),
    /正在启动或停止/,
  );
  sessions.starting = false;
  sessions.stopping = true;
  await assert.rejects(
    assertWorldMutation(sessions, inventory, ["idle"]),
    /正在启动或停止/,
  );
});

test("independent leases tolerate external games but never overlap an active world", async () => {
  const {sessions, inventory, processes} = fixture();
  const resource = {operation:"import", source:"C:/idle", target:"C:/library/new", lease:{worldLockHeld:true}};
  processes.push({pid:999, path:processes[0].path});
  await assertWorldMutation(sessions,inventory,[],resource);
  await assert.rejects(assertWorldMutation(sessions,inventory,[],{...resource, lease:{worldLockHeld:false}}), {code:"WORLD_BUSY", blockingPid:999});
  await assert.rejects(assertWorldMutation(sessions,inventory,[],{...resource, lease:{active:false, worldLockHeld:false}}), /锁已释放/);
  for (const source of ["C:/saves", "C:/saves/world1/db"])
    await assert.rejects(assertWorldMutation(sessions,inventory,[],{...resource,source}), /重叠/);
  processes.pop();
  sessions.bridge.snapshot = () => ({sessions:[]});
  await assertWorldMutation(sessions,inventory,["idle"]);
  processes[0].createdMs = 2500;
  await assert.rejects(assertWorldMutation(sessions,inventory,["idle"]), {code:"WORLD_BUSY", blockingPid:201});
});

test("startup and teardown guard both physical paths, including a stopped worker still releasing its world", async () => {
  const {sessions, inventory} = fixture();
  const target = {operation:"clone", source:"C:/idle", target:"C:/library/new", lease:{worldLockHeld:true}};
  sessions.starting = true;
  sessions.startingWorld = {worldId:"third", actualWorldPath:"C:/third"};
  await assertWorldMutation(sessions, inventory, [], target);
  await assert.rejects(assertWorldMutation(sessions, inventory, ["third"], target), {code:"WORLD_BUSY"});
  for (const patch of [{source:"C:/third/db"}, {target:"C:/third"}])
    await assert.rejects(assertWorldMutation(sessions, inventory, [], {...target, ...patch}), /重叠/);
  sessions.startingWorld = {worldId:null};
  await assert.rejects(assertWorldMutation(sessions, inventory, [], target), {code:"WORLD_BUSY"});
  sessions.starting = false;
  sessions.stopping = true;
  const w = sessions.workers[0];
  w.session.running = false;
  w.stopping = Promise.resolve();
  await assertWorldMutation(sessions, inventory, [], target);
  await assert.rejects(assertWorldMutation(sessions, inventory, [], {...target, source:w.session.actualWorldPath}), /重叠/);
  w.session.storageMode = "shared";
  await assert.rejects(assertWorldMutation(sessions, inventory, [], target), /共享模式/);
});
