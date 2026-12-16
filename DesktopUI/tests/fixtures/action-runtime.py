# -*- coding: utf-8 -*-
# 只在内存构造 ModSDK 环境，验证导出的客户端脚本。
import sys
import types

def module(name):
    value = types.ModuleType(name)
    sys.modules[name] = value
    if '.' in name:
        parent, field = name.rsplit('.', 1)
        setattr(sys.modules[parent], field, value)
    return value

class Stub(object):
    def __init__(self, *args, **kwargs):
        self.fov, self.anchor = 70., (0., 0., 0.)
        self.values = {}
    def __getattr__(self, key):
        if key.startswith('Create'):
            return lambda *args: self
        return lambda *args: True
    def Set(self, key, value):
        self.values[key] = value
    def GetFov(self):
        return self.fov
    def SetFov(self, fov):
        self.fov = fov
        return True
    def GetCameraAnchor(self):
        return self.anchor
    def SetCameraAnchor(self, value):
        self.anchor = value
        return True
    def GetPerspective(self):
        return 0

class Mod(object):
    @staticmethod
    def Binding(**kwargs):
        return lambda cls: cls
    @staticmethod
    def InitClient():
        return lambda method: method

module('mod')
module('mod.common')
module('mod.common.mod').Mod = Mod
module('mod.client')
api = module('mod.client.extraClientApi')
factory = Stub()
api.GetEngineCompFactory = lambda: factory
api.GetClientSystemCls = lambda: Stub
api.GetEngineNamespace = api.GetEngineSystemName = lambda: 'engine'
api.GetLocalPlayerId = lambda: 'local'
api.GetLevelId = lambda: 'level'
api.GetTopUI = lambda: 'hud_screen'
systems = {}
api.GetSystem = lambda ns, name: systems.get(ns)
scope = {}
eval(compile(sys.stdin.read(), 'modMain.py', 'exec'), scope)
clock = [1000.]
scope['time'] = types.ModuleType('clock')
scope['time'].time = lambda: clock[0]
system = scope['ActionSystem']('DgnActions', 'Client')
assert system.Play('roll', 'initial')['playing']
clock[0] += .23
system.Tick()
assert abs(factory.fov - 67) < .0001
assert abs(factory.anchor[1] + .32) < .0001
factory.fov = 83
system.Tick()
system.Stop()
assert factory.fov == 83 and factory.anchor == (0., 0., 0.)
assert not system.Status()['playing'] and factory.values['query.mod.dgn_action'] == 0.
npc = systems['customNPC'] = Stub()
runtime = npc.AnimationRuntime = Stub()
runtime._states = {'local': dict(state=dict(animation_id='ccdl_action_dash', token=17), compiled=dict(duration=.96))}
runtime._Progress = lambda instance, now: (.44, .5, False)
scope['ACTIONS'][1]['follow'] = True
system.Tick()
assert system.Status()['following'] and abs(system.Status()['time'] - .22) < .0001
assert abs(factory.fov - 86.) < .0001
system.Stop()
system.Tick()
assert not system.Status()['playing']
runtime._states['local']['state']['token'] = 18
system.Tick()
assert system.Status()['playing']
systems['newitem'] = Stub()
systems['newitem'].playerActions = Stub()
systems['newitem'].playerActions.action = 2
system.Tick()
assert not system.Status()['playing'] and factory.fov == 83
print('action runtime ok')
