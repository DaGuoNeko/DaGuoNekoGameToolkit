import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";

const rad = THREE.MathUtils.degToRad;
function box(parent, color, size, position) {
  const part = new THREE.Mesh(new THREE.BoxGeometry(...size),new THREE.MeshStandardMaterial({color, roughness:.76}));
  part.position.set(...position);
  parent.add(part);
  return part;
}
function build(first) {
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(first ? 70 : 38, 1, .1, 600);
  const nodes = {}, hands = {};
  scene.background = new THREE.Color(first ? 0x26384b : 0x202c3c);
  scene.fog = new THREE.Fog(scene.background,70,210);
  const light = new THREE.DirectionalLight(0xfff5dc,2.2);
  light.position.set(-32,60,45);
  scene.add(light,new THREE.HemisphereLight(0xf0faff,0x768bb0,1.65));
  const grid = new THREE.GridHelper(384,48,0x568b9e,0x3e5368);
  scene.add(grid);
  if (first) {
    for (const [x,y,z] of [[-24,4,-52],[-24,12,-52],[24,4,-64],[32,4,-64],[32,12,-64],[-16,4,-52]]) {
      box(scene,0x3f5d74,[7.9,7.9,7.9],[x,y,z]);
      box(scene,0x5e9c9c,[8,.5,8],[x,y+4,z]);
    }
    camera.rotation.x = -.2;
    scene.add(camera);
  } else {
    camera.position.set(26,25,57);
    camera.lookAt(0,16,0);
  }
  const joint = (name,parent,position,rotation=[0,0,0]) => {
    const group = new THREE.Group();
    parent.add(group);
    nodes[name] = {group,position,rotation};
    return group;
  };
  const blue = 0x4777b6, navy = 0x253a58, skin = 0xffbc88, mint = 0x50dbbb;
  let body;
  if (!first) {
    const root = joint("root",scene,[0,16,0]);
    const waist = joint("waist",root,[0,-4,0]);
    body = joint("body",waist,[0,0,0]);
    box(body,blue,[8,12,4],[0,6,0]);
    box(body,navy,[8.15,2,4.15],[0,1,0]);
    box(body,mint,[2,2,4.22],[0,1,0]);
    box(body,0x95d6fa,[1,7,.2],[0,8,2]);
    const head = joint("head",body,[0,12,0]);
    box(head,skin,[8,8,8],[0,4,0]);
    box(head,navy,[8.2,2.4,8.2],[0,7,0]);
    box(head,navy,[8.2,5.9,3],[0,3,-2.6]);
    box(head,mint,[8.25,1,8.25],[0,6,0]);
    for (const sign of [-1,1]) box(head,navy,[1.1,1.4,.25],[sign*2,3.9,4]);
    box(head,0xac6152,[2,.45,.2],[0,1.65,4]);
    for (const [side,sign] of [["right",-1],["left",1]]) {
      const leg = joint(side+"Leg",waist,[sign*2,0,0]);
      box(leg,navy,[3.95,12,4],[0,-6,0]);
      box(leg,0x182637,[4,3,4.3],[0,-10.5,.1]);
      box(leg,0x629ce2,[4.05,.65,4.35],[0,-9,.1]);
    }
  }
  for (const [side,sign] of [["right",-1],["left",1]]) {
    const arm = first ? joint(side+"Arm",camera,[-sign*5.4,-5.6,-5.5],[79,-sign*9,sign*2])
      : joint(side+"Arm",body,[sign*6,10,0]);
    const sleeve = new THREE.Group();
    arm.add(sleeve);
    box(sleeve,blue,[4,8,4],[0,-2,0]);
    box(sleeve,mint,[4.1,1.2,4.1],[0,-5.4,0]);
    box(sleeve,skin,[3.95,4,3.95],[0,-8,0]);
    const grip = joint(side+"Item",arm,[0,-9,first ? -1 : 2],[first ? -79 : 0,0,0]);
    const block = box(grip,0x47baa9,[4,4,4],[0,2,0]);
    box(block,0x9cf1d5,[4.05,.6,4.05],[0,1.7,0]);
    const map = box(grip,0xfbe5b4,[8,7,.5],[0,3.4,0]);
    box(map,0x4da895,[4,2,.6],[-1,1,0]);
    box(map,0x588bb6,[2,3,.65],[1,-1,0]);
    const crystal = new THREE.Mesh(new THREE.OctahedronGeometry(2.4), new THREE.MeshStandardMaterial({
      color:0x68f5dc,emissive:0x145f65, flatShading:true, metalness:.18,roughness:.25
    }));
    crystal.scale.y = 1.55; crystal.position.y = 3.5; grip.add(crystal);
    hands[side] = {sleeve,models:{block,map,crystal}};
  }
  function render(renderer,frame,width,height) {
    const prefix = first ? "first." : "third.";
    for (const [name,{group,position,rotation}] of Object.entries(nodes)) {
      const read = key => frame.pose[prefix+name+"."+key];
      const delta = read("position"), angle = read("rotation");
      group.position.set(...position.map((v,i)=>v+(delta?.[i]||0)));
      group.rotation.set(...rotation.map((v,i)=>rad(v+(angle?.[i]||0))),"ZYX");
      group.scale.set(...(read("scale")||[1,1,1]));
    }
    for (const [side,{sleeve,models}] of Object.entries(hands)) {
      sleeve.visible = !first || frame.hands[side].show;
      for (const [key,model] of Object.entries(models)) model.visible = frame.hands[side].item === key;
    }
    if (first) {
      camera.fov = frame.fov;
      camera.position.set(...frame.offset.map((v,i)=>v*16+(i===1?26:0)));
      // 窄视口缩小手部参考架，镜头角度和关键帧单位不变。
      const fit = Math.min(1,width/height);
      for (const name of ["leftArm","rightArm"]) nodes[name].group.position.x *= fit;
    } else camera.fov = Math.max(38,2 * THREE.MathUtils.radToDeg(Math.atan(.28 * height/width)));
    camera.aspect = width/height; camera.updateProjectionMatrix();
    renderer.render(scene,camera);
  }
  return {camera,render,dispose(){
    scene.traverse(x=>{x.geometry?.dispose();x.material?.dispose();});
  }};
}

export function actionView(canvas,first,interactive=true) {
  const rig = build(first);
  const renderer = new THREE.WebGLRenderer({canvas,antialias:true,preserveDrawingBuffer:!interactive});
  renderer.setPixelRatio(interactive ? Math.min(window.devicePixelRatio,2) : 1);
  let frame, width, height;
  const draw = () => { if (width && height && frame) rig.render(renderer,frame,width,height); };
  const controls = !first && interactive ? new OrbitControls(rig.camera,canvas) : null;
  if (controls) {
    controls.target.set(0,16,0); controls.minDistance = 24; controls.maxDistance = 130;
    controls.update(); controls.saveState(); controls.addEventListener("change",draw);
  }
  return {
    reset:()=>controls?.reset(),
    update(next,w,h) {
      if (width !== w || height !== h) { width=w; height=h; renderer.setSize(w,h,false); }
      frame=next; draw();
    },
    dispose(){ controls?.dispose(); rig.dispose(); renderer.dispose(); renderer.forceContextLoss(); }
  };
}

export function actionImage({width,height,frame,view}) {
  const canvas = document.createElement("canvas");
  canvas.width=width; canvas.height=height;
  const context = canvas.getContext("2d");
  const views = view === "both" ? ["third","first"] : [view];
  let offset = 0;
  for (const [i,name] of views.entries()) {
    const panel = document.createElement("canvas"), w = Math.floor(width*(i+1)/views.length)-offset;
    const renderer = actionView(panel,name==="first",false);
    try {
      renderer.update(frame,w,height);
      context.drawImage(panel,offset,0);
      offset+=w;
    } finally { renderer.dispose(); }
  }
  return {dataUrl:canvas.toDataURL("image/png")};
}
