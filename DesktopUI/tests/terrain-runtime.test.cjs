const { runPython3 } = require("./fixtures/python3.cjs");
const test = require("node:test"), assert = require("node:assert/strict");
const runtime = require("../electron/domains/worlds/terrain-runtime.cjs");
test("runtime probes bind chunk bounds to the entity dimension and restore height probes", () => {
  const dimension = runtime.dimensionProbeCode("123", 7, [-64, 0, 319]);
  assert.match(dimension, /CreateChunkSource\(player\)/);
  assert.match(dimension, /GetChunkMinPos\(chunk\)/);
  assert.match(dimension, /GetChunkMaxPos\(chunk\)/);
  assert.match(dimension, /candidateReads/);
  assert.match(dimension, /DIMENSION_RESTORE_FAILED/);
  const height = runtime.buildHeightProbeCode("123", 3, [256, 512]);
  assert.match(height, /before/);
  assert.match(height, /readback/);
  assert.match(height, /restored/);
  assert.match(height, /minecraft:stone/);
});
test("height probe checks actual changes and restores every attempted position independently", () => {
  const script = `import sys,types,json,copy
code=${JSON.stringify(runtime.buildHeightProbeCode("123", 0, [71,72]))}
class Comp:
 def CreateDimension(self,p):return self
 def CreatePos(self,p):return self
 def CreateBlockInfo(self,p):return self
 def CreateBlockState(self,p):return self
 def GetEntityDimensionId(self):return 0
 def GetFootPos(self):return (-0.5,70,0.5)
 def GetBlockNew(self,p,d):
  assert p[0]==-1 and p[2]==0 and d==0
  y=p[1]
  if mode=='readError' and len(calls)==1:raise ValueError('BAD_READ')
  if mode=='unknown' and y==71 and len(calls)>=3:raise ValueError('UNVERIFIED')
  return dict(world[y])
 def GetBlockStates(self,p,d):return self.GetBlockStatesFromAuxValue(world[p[1]]['name'],world[p[1]]['aux'])
 def GetBlockStatesFromAuxValue(self,n,a):
  if n=='minecraft:air':return None
  if mode=='missingState' and n=='minecraft:dirt':return None
  if mode=='badState' and n=='minecraft:dirt' and len(calls)>=3:return {'variant':42}
  return {'variant':a} if n=='minecraft:dirt' else {}
 def GetBlockEntityData(self,d,p):
  if mode=='entity' and p[1]==72:return {'items':[1]}
  if mode=='badEntity' and p[1]==71 and len(calls)>=3:return {}
 def GetLiquidBlock(self,p,d):
  if mode=='liquid' and p[1]==72:return {'name':'minecraft:water'}
 def GetBlockAuxValueFromStates(self,n,s):return -1 if mode=='badAux' else s.get('variant',0)
 def SetBlockNew(self,p,b,*args):
  y=p[1]
  calls.append((y,b['name']))
  if mode=='ignored' and len(calls)==1:return False
  if mode=='mismatch' and len(calls)==1:return True
  if mode=='restoreFailure' and len(calls)==3:raise ValueError('FAILED_FIRST')
  if mode=='restoreIgnored' and len(calls)==3:return False
  world[y]=dict(b)
  if mode=='restoreAux' and len(calls)==3:world[y]['aux']=0
  if mode=='writeException' and len(calls)==2:raise ValueError('AFTER_CHANGE')
  return True
api=types.ModuleType('mod.server.extraServerApi')
api.GetPlayerList=lambda:['123']
api.GetEngineCompFactory=Comp
api.GetLevelId=lambda:'level'
mod=types.ModuleType('mod');server=types.ModuleType('mod.server');mod.server=server;server.extraServerApi=api
sys.modules.update({'mod':mod,'mod.server':server,'mod.server.extraServerApi':api})
original={71:{'name':'minecraft:dirt','aux':1},72:{'name':'minecraft:stone','aux':0}}
for mode in ['ok','air','ignored','mismatch','writeException','readError','restoreFailure','restoreIgnored','restoreAux','badState','badEntity','unknown','entity','liquid','badAux','missingState']:
 if mode=='air':original[71]={'name':'minecraft:air','aux':0}
 else:original[71]={'name':'minecraft:dirt','aux':1}
 world=copy.deepcopy(original)
 calls=[]
 env={}
 exec(code,env)
 result=env['_result']
 assert result['ok']==(mode in ('ok','air')),(mode,result)
 assert result['write'] is not result['readback']
 if mode in ('entity','liquid','badAux','missingState'):
  assert not calls and not result['restored'],(mode,calls)
 elif mode in ('restoreFailure','restoreIgnored','restoreAux','badState','badEntity','unknown'):
  assert result['restoreError']=='RESTORE_FAILED' and [r['ok'] for r in result['restored']]==[False,True],(mode,result)
  assert world[72]==original[72]
 else:
  assert world==original and all(r['ok'] for r in result['restored']),(mode,result,world)
  if mode=='ok':
   assert calls==[(71,'minecraft:stone'),(72,'minecraft:glass'),(71,'minecraft:dirt'),(72,'minecraft:stone')]
   assert [r['block'] for r in result['restored']]==[r['block'] for r in result['before']]
  if mode=='ignored':assert not result['write'][0]['ok'] and len(calls)==1
  if mode=='mismatch':assert result['write'][0]['ok'] and not result['readback'][0]['ok']
  if mode=='writeException':assert result['failedY']==72 and len(calls)==4
  if mode=='readError':assert not result['readback'][0]['ok'] and len(calls)==2
print('ok')
`;
  const result = runPython3(["-"], { input: script });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /ok/);
});
test("terrain Python guards unloaded/changed dimensions, compares before writes, detects partial failure and safely undoes", () => {
  const air = { name: "minecraft:air", states: {}, entity: null }, stone = { name: "minecraft:stone", states: {}, entity: null };
  const data = { id: "fixture", player: "123", dimension: 3, min: [0,64,0], max: [1,64,0], op: "write", writes: [0,1].map(x=>({pos:[x,64,0],before:air,after:stone})) };
  const setup = `import sys,types,json,copy
unicode=type('LegacyUnicode',(str,),{})
world={(0,64,0):json.loads('${JSON.stringify(air)}'),(1,64,0):json.loads('${JSON.stringify(air)}')}
state={'dimension':3,'loaded':True,'writes':0,'saved':0,'areas':set(),'timers':[],'fail':None}
class Comp:
 def CreateBlockInfo(self,*a):return self
 def CreateBlockState(self,*a):return self
 def CreateChunkSource(self,*a):return self
 def CreateDimension(self,*a):return self
 def CreateGame(self,*a):return self
 def GetEntityDimensionId(self):return state['dimension']
 def GetBlockNew(self,p,d):return {'name':world[p]['name'],'aux':0}
 def GetBlockStates(self,p,d):return copy.deepcopy(world[p]['states'])
 def GetBlockEntityData(self,d,p):return copy.deepcopy(world[p]['entity'])
 def GetLiquidBlock(self,p,d):return world[p].get('liquid')
 def GetBlockAuxValueFromStates(self,n,s):return -1 if n==b'minecraft:unknown' else 0
 def SetBlockNew(self,p,b,*a):
  if state['fail']==p:return False
  if world[p].get('liquid') and b['name']=='minecraft:air':
   world[p]={'name':'minecraft:water','states':{},'entity':None}
   return True
  world[p]={'name':b['name'].decode() if isinstance(b['name'],bytes) else b['name'],'states':{},'entity':None};state['writes']+=1;return True
 def SetBlockEntityData(self,d,p,n):world[p]['entity']=copy.deepcopy(n);return True
 def SetAddArea(self,k,*a):state['areas'].add(k);return True
 def DeleteArea(self,k):state['areas'].discard(k);return True
 def CheckChunkState(self,*a):return state['loaded']
 def AddTimer(self,t,fn):state['timers'].append(fn)
c=Comp()
api=types.ModuleType('mod.server.extraServerApi');api.GetEngineCompFactory=lambda:c;api.GetLevelId=lambda:'level';api.GetPlayerList=lambda:['123']
mod=types.ModuleType('mod');server=types.ModuleType('mod.server');mod.server=server;server.extraServerApi=api
sys.modules.update({'mod':mod,'mod.server':server,'mod.server.extraServerApi':api})
sv=types.ModuleType('serverlevel')
def save():state['saved']+=1
sv.save_game_data=save;sys.modules['serverlevel']=sv
`;
  const advance = "\nif state['loaded'] and state['timers']:state['timers'].pop()()\n";
  const start = `exec(${JSON.stringify(runtime.startCode(data))})\n` + advance;
  const script = setup + start + `assert _dgn_terrain_batch.result['phase']=='done'
assert state['writes']==2 and state['saved']==1 and not state['areas']
` + start + `assert _dgn_terrain_batch.result['phase']=='error' and state['writes']==2
` + `exec(${JSON.stringify(runtime.startCode({ ...data, op: "undo" }))})
${advance}
assert _dgn_terrain_batch.result['phase']=='done' and world[(0,64,0)]['name']=='minecraft:air'
state['loaded']=False
` + start + `assert _dgn_terrain_batch.result['phase']=='loading' and state['areas']
state['dimension']=4
state['timers'].pop()()
assert _dgn_terrain_batch.result['phase']=='error' and not state['areas'] and state['writes']==4
state['loaded']=True;state['dimension']=3;state['fail']=(1,64,0)
` + start + `assert _dgn_terrain_batch.result['phase']=='error' and _dgn_terrain_batch.result['completed']==1
_dgn_terrain_batch.liquidSkipped=True
_dgn_terrain_batch.verify()
assert _dgn_terrain_batch.result['phase']=='error' and _dgn_terrain_batch.result['completed']==1
state['fail']=None
exec(${JSON.stringify(runtime.startCode({ ...data, op: "undo" }))})
${advance}
assert _dgn_terrain_batch.result['phase']=='done'
assert all(b['name']=='minecraft:air' for b in world.values())
world[(0,64,0)]={'name':'minecraft:oak_stairs','states':{},'entity':None,'liquid':{'name':'minecraft:water','aux':0}}
_dgn_terrain_batch.write((0,64,0),{'name':'minecraft:air','states':{},'entity':None})
assert world[(0,64,0)]['name']=='minecraft:air'
state['loaded']=False
` + start + `exec(${JSON.stringify(runtime.cancelCode("fixture"))})
state['timers'].pop()()
assert not state['areas'] and all(b['name']=='minecraft:air' for b in world.values())
print('ok')
`;
  const result = runPython3(["-"], { input: script, encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /ok/);
});
