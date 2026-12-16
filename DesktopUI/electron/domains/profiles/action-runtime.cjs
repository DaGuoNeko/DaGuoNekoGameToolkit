// 将固定的客户端实现和经过验证的数据分开，工程内容不拼接到可执行指令中。
const runtime = String.raw`# -*- coding: utf-8 -*-
from __future__ import division
import time
import json
import base64
import mod.client.extraClientApi as api
from mod.common.mod import Mod

REVISION = '__REVISION__'
ACTIONS = json.loads(base64.b64decode('__DATA__'))
CF = api.GetEngineCompFactory()
ACTIVE = 'query.mod.dgn_action'
TIME = 'query.mod.dgn_time'
WEIGHT = 'query.mod.dgn_weight'


@Mod.Binding(name='DgnActions', version='1.0.0')
class ActionsMod(object):
    @Mod.InitClient()
    def Init(self):
        api.RegisterSystem('DgnActions', 'Client', 'dgnActionsScripts.modMain.ActionSystem')


def curve(action, key, t, default):
    frames = action['tracks'].get(key)
    if not frames:
        return default
    if t <= frames[0][0]:
        return frames[0][1:]
    for left, right in zip(frames, frames[1:]):
        if t < right[0]:
            u = (t - left[0]) / (right[0] - left[0])
            mode = action['easing'].get(key)
            if mode == 'smooth':
                u = u * u * (3 - 2 * u)
            if mode == 'step':
                u = 0
            return [a + (b - a) * u for a, b in zip(left[1:], right[1:])]
    return frames[-1][1:]


class ActionSystem(api.GetClientSystemCls()):
    def __init__(self, namespace, name):
        super(ActionSystem, self).__init__(namespace, name)
        self.current = self.player = self.query = self.camera = None
        self.owned = {}
        self.particles = []
        self.held = self.render = self.items = None
        self.source = None
        self.blocked = None
        self.yielded = set()
        self.lastError = None
        self.position = 0
        for event, callback in [('GameRenderTickEvent', self.Tick), ('DimensionChangeClientEvent', self.Stop),
                                ('UnLoadClientAddonScriptsBefore', self.Stop)]:
            self.ListenForEvent(api.GetEngineNamespace(), api.GetEngineSystemName(), event, self, callback)

    def Bind(self, player):
        level = api.GetLevelId()
        registry = CF.CreateQueryVariable(level)
        for key in (ACTIVE, TIME, WEIGHT):
            registry.Register(key, 0.0)
        render = CF.CreateActorRender(player)
        for i, action in enumerate(ACTIONS, 1):
            name = str(action['id'])
            cond = '%s == %d' % (ACTIVE, i)
            for view in ['first', 'third']:
                if not any(k.startswith(view + '.') for k in action['tracks']):
                    continue
                alias = 'dgn_' + name + '_' + view
                if not render.AddPlayerAnimation(alias, 'animation.dgn.' + name + '.' + view):
                    raise RuntimeError('ACTION_ANIMATION_BIND')
                if view == 'first':
                    added = render.AddPlayerAnimationIntoState('root', 'first_person', alias, cond)
                else:
                    added = render.AddPlayerScriptAnimate(alias, '!variable.is_first_person && ' + cond, True)
                if not added:
                    raise RuntimeError('ACTION_STATE_BIND')
            if not render.AddPlayerRenderController('controller.render.dgn.' + name, 'variable.is_first_person && ' + cond):
                raise RuntimeError('ACTION_RENDER_BIND')
        if not render.RebuildPlayerRender(False):
            raise RuntimeError('ACTION_REBUILD')
        self.render = render
        self.items = CF.CreateItem(player)
        try:
            from newitemScripts.firstPersonHeldPose import FirstPersonHeldPose
            self.held = FirstPersonHeldPose()
        except ImportError:
            self.held = None
        self.query = CF.CreateQueryVariable(player)
        self.camera = CF.CreateCamera(level)
        self.player = player

    def Status(self):
        return dict(revision=REVISION, playing=self.current is not None,
                    actionId=self.current['id'] if self.current else None, time=self.position, error=self.lastError,
                    nativeHeld=bool(self.held and self.held.written), following=self.source is not None)

    def Play(self, name, revision=None):
        if revision is not None and revision != REVISION:
            raise RuntimeError('ACTION_VERSION_CHANGED')
        if getattr(getattr(api.GetSystem('newitem', 'newitemClientSystem'), 'playerActions', None), 'action', 0):
            raise RuntimeError('ACTION_ALREADY_CONTROLLED')
        for index, action in enumerate(ACTIONS, 1):
            if name == action['id'] or (name and name == action['binding']):
                self.Stop()
                player = api.GetLocalPlayerId()
                if not player:
                    raise RuntimeError('ACTION_NO_PLAYER')
                if self.player != player:
                    self.Bind(player)
                self.lastError = None
                self.current = action
                self.source = None
                self.index = index
                self.started = time.time()
                self.last = -1
                self.cycle = 0
                self.Tick()
                return self.Status()
        raise RuntimeError('ACTION_NOT_FOUND')

    def Restore(self, key):
        if key in self.owned:
            base, written = self.owned.pop(key)
            if getattr(self.camera, 'Get' + key)() == written:
                getattr(self.camera, 'Set' + key)(base)

    def Camera(self, key, offset):
        if key in self.yielded:
            return
        current = getattr(self.camera, 'Get' + key)()
        if current is None:
            return
        base, written = self.owned.get(key, (current, current))
        if current != written:
            self.owned.pop(key, None)
            self.yielded.add(key)
            return
        value = max(30., min(110., base + offset)) if key == 'Fov' else tuple(a + b for a, b in zip(base, offset))
        if current != value and getattr(self.camera, 'Set' + key)(value):
            self.owned[key] = (base, getattr(self.camera, 'Get' + key)())

    def Events(self, start, end):
        for e in sorted(self.current['events'], key=lambda row: row['time']):
            if start < e['time'] <= end:
                pos = CF.CreatePos(self.player).GetFootPos()
                if e['type'] == 'sound':
                    CF.CreateCustomAudio(api.GetLevelId()).PlayCustomMusic(str(e['name']), pos, 1., 1., False, None)
                elif e['type'] == 'particle':
                    entity = self.CreateEngineParticle(str(e['name']), pos)
                    if entity:
                        self.particles.append((entity, time.time() + 3.0))
                        api.CreateComponent(entity, 'Minecraft', 'particleControl').Play()
                else:
                    self.BroadcastEvent('DgnActionMarker', dict(actionId=self.current['id'], name=e['name'], time=e['time']))

    def CleanupParticles(self, now):
        for entity, expiry in self.particles[:]:
            if now is None or now >= expiry:
                self.DestroyEntity(entity)
                self.particles.remove((entity, expiry))

    def Follow(self, now):
        npc = api.GetSystem('customNPC', 'customNPCClientSystem')
        runtime = getattr(npc, 'AnimationRuntime', None)
        player = api.GetLocalPlayerId()
        instance = getattr(runtime, '_states', {}).get(player)
        state = instance.get('state', {}) if instance else {}
        token = state.get('token')
        if token is None or instance.get('stop_at') is not None or token == self.blocked:
            if self.source is not None:
                self.Stop()
            return None
        name = state.get('animation_id')
        action = next((a for a in ACTIONS if a.get('follow') and a['binding'] == name), None)
        if not action:
            if self.source is not None:
                self.Stop()
            return None
        position, weight, finished = runtime._Progress(instance, now)
        if finished:
            if self.source is not None:
                self.Stop()
            return None
        if self.source != token:
            self.Stop()
            self.blocked = token
            if self.player != player:
                self.Bind(player)
            self.current = action
            self.index = ACTIONS.index(action) + 1
            self.started = now
            self.last = -1
            self.cycle = 0
            self.source = token
            self.blocked = None
            self.lastError = None
        return position * action['duration'] / max(.001, instance['compiled']['duration']), weight

    def Tick(self, args=None):
        try:
            now = time.time()
            self.CleanupParticles(now)
            if getattr(getattr(api.GetSystem('newitem', 'newitemClientSystem'), 'playerActions', None), 'action', 0):
                if self.current:
                    self.Stop()
                return
            follow = None
            if not self.current or self.source is not None:
                if any(a.get('follow') for a in ACTIONS):
                    follow = self.Follow(now)
                if not self.current:
                    return
            if self.player != api.GetLocalPlayerId() or api.GetTopUI() not in ('hud_screen', 'hud.hud_screen', 'in_game_play_screen'):
                return self.Stop()
            a = self.current
            elapsed = follow[0] if follow else max(0., now - self.started) * a['speed']
            length = a['duration']
            if not follow and elapsed >= length and not a['loop']:
                self.Events(self.last, length)
                return self.Stop()
            cycle, t = divmod(elapsed, length)
            if follow:
                cycle, t = self.cycle + int(elapsed < self.last), min(elapsed, length)
            if cycle != self.cycle:
                self.Events(self.last, length)
                self.last = -1
                self.cycle = cycle
            weight = min(1., t / a['fadeIn'] if a['fadeIn'] else 1.,
                         (length - t) / a['fadeOut'] if a['fadeOut'] else 1.)
            if follow:
                weight *= follow[1]
            self.position = t
            self.query.Set(TIME, float(t))
            self.query.Set(WEIGHT, float(weight))
            first = CF.CreatePlayerView(self.player).GetPerspective() == 0
            self.query.Set(ACTIVE, float(self.index) if first or not follow else 0.)
            if self.held:
                if first:
                    kind = {'roll': 1, 'dash': 2, 'guard': 3}.get(a['id'], 0)
                    self.held.Update(self.render, self.items, self.started, kind, t, length)
                else:
                    self.held.Reset()
            if first:
                if getattr(api.GetSystem('morebow', 'morebowClient'), 'isUsingItem', False):
                    self.Restore('Fov')
                    self.yielded.add('Fov')
                if 'camera.fov' in a['tracks']:
                    self.Camera('Fov', weight * curve(a, 'camera.fov', t, [0])[0])
                if 'camera.offset' in a['tracks']:
                    self.Camera('CameraAnchor', [v * weight for v in curve(a, 'camera.offset', t, [0,0,0])])
            else:
                self.Restore('Fov')
                self.Restore('CameraAnchor')
            self.Events(self.last, t)
            self.last = t
        except Exception as exc:
            self.lastError = type(exc).__name__
            self.Stop()

    def Stop(self, args=None):
        if self.source is not None:
            self.blocked = self.source
            self.source = None
        self.current = None
        self.position = 0
        self.yielded.clear()
        try:
            if self.query:
                self.query.Set(ACTIVE, 0.)
        finally:
            try:
                self.Restore('Fov')
            finally:
                try:
                    self.Restore('CameraAnchor')
                finally:
                    try:
                        if self.held:
                            self.held.Reset()
                    finally:
                        self.CleanupParticles(None)
        return self.Status()

    def Destroy(self):
        self.Stop()
`;

function manifest(type, header, moduleId) {
  return JSON.stringify({ format_version: 1,
    header: { name:"DgnActions " + type, description:"动作设计 · 本地播放", version:[1,0,0], uuid:header, min_engine_version:[1,16,0] },
    modules:[{ type, uuid:moduleId, version:[1,0,0], description:"DgnActions" }]
  }, null, 2);
}
function clientFiles(project, revision) {
  if (!/^(initial|[a-f0-9]{64})$/.test(revision)) throw Error("动作版本无效");
  return {
    "DgnActionsR/manifest.json":manifest("resources","fb9a58c1-9e96-44d4-872c-64a6b47b6b5b","73f3200d-1365-40b8-b962-af992b72023b"),
    "DgnActionsB/manifest.json":manifest("data","ea76cb10-659d-4124-88cb-9ba9ea066b5d","7eeaab80-fda3-42bd-b100-287b2e268951"),
    "DgnActionsB/dgnActionsScripts/__init__.py":"",
    "DgnActionsB/dgnActionsScripts/modMain.py":runtime.replace("__REVISION__",revision)
      .replace("__DATA__",Buffer.from(JSON.stringify(project.actions)).toString("base64"))
  };
}
module.exports = { clientFiles };
