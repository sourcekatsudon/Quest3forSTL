import {Box3, BufferGeometry, Group, Matrix4, Mesh, MeshStandardMaterial, Vector3} from 'three';
import {MeshBVH} from 'three-mesh-bvh';

// STEP tessellation is already expressed in one common frame, in metres.
export function contacts(geometries:BufferGeometry[], tolerance=.0002){
 const graph=geometries.map(()=>new Set<number>());
 const boxes=geometries.map(g=>{
  g.computeBoundingBox();
  return g.boundingBox!.clone().expandByScalar(tolerance/2);
 });
 const trees:MeshBVH[]=[];
 const identity=new Matrix4();
 for(let i=0;i<boxes.length;i++)for(let j=0;j<i;j++){
  if(!boxes[i].intersectsBox(boxes[j]))continue;
  const tree=trees[j]??=new MeshBVH(geometries[j],{indirect:true});
  const hit=tree.closestPointToGeometry(geometries[i],identity,undefined,undefined,tolerance,tolerance);
  if(hit && hit.distance<=tolerance){graph[i].add(j);graph[j].add(i);}
 }
 return graph;
}

export class Piece extends Group {
 ids:number[]=[];
 pivot=new Vector3();
 // World position of a CAD point after arbitrary hand rotations.
 at(point:Vector3){
  return point.clone().sub(this.pivot).multiplyScalar(this.scale.x).applyQuaternion(this.quaternion).add(this.position);
 }
}

export class Bench {
 readonly dock=new Piece();
 readonly pieces=new Set<Piece>();
 readonly centers:Vector3[];
 readonly views:Mesh<BufferGeometry,MeshStandardMaterial>[];
 readonly graph:Set<number>[];
 readonly width:number;
 readonly depth:number;
 readonly height:number;
 readonly scaleFactor:number;
 constructor(sources:Mesh[],origin:Vector3,yaw:number){
  const shapes=sources.map(s=>s.geometry);
  this.graph=contacts(shapes);
  this.centers=shapes.map(g=>g.boundingBox!.getCenter(new Vector3()));
  this.views=sources.map(s=>{
   const view=new Mesh(s.geometry,new MeshStandardMaterial({color:0xd6dfe5,roughness:.52}));
   view.name=s.name;
   return view;
  });
  const bounds=new Box3();
  shapes.forEach(g=>bounds.union(g.boundingBox!));
  const cols=Math.ceil(Math.sqrt(sources.length*1.6)),rows=Math.ceil(sources.length/cols);
  const edge=Math.max(.001,...bounds.getSize(new Vector3()).toArray());
  const biggest=Math.max(.001,...shapes.map(g=>g.boundingBox!.getSize(new Vector3()).length()));
  const k=this.scaleFactor=Math.min(.28/edge,.93/cols/biggest,.55/rows/biggest);
  const pitch=biggest*k+.036;
  this.width=Math.max(.68,cols*pitch+.06);
  this.depth=rows*pitch+.08;
  this.height=origin.y;
  const place=(piece:Piece,x:number,y:number,z:number)=>{
   piece.scale.setScalar(k);
   piece.rotation.y=yaw;
   piece.position.set(x,y,z).applyQuaternion(piece.quaternion).add(origin);
  };
  place(this.dock,0,.23,-.09);
  this.views.forEach((view,i)=>{
   const piece=new Piece();
   piece.pivot.copy(this.centers[i]);
   place(piece,(i%cols-(cols-1)/2)*pitch,shapes[i].boundingBox!.getSize(new Vector3()).y*k/2,
    (Math.floor(i/cols)-(rows-1)/2)*pitch);
   this.join(piece,[i]);
   this.pieces.add(piece);
   const handle=new Group();
   const surface=new Mesh(view.geometry,view.material);
   surface.position.copy(this.centers[i]).negate();
   handle.add(surface);
   this.handles.push(handle);
  });
  this.alignHandles();
 }
 // Logical groups move independently of the persistent XR handles. Keeping
 // one handle per part preserves both pointer captures across a split.
 readonly handles:Group[]=[];
 private grips=new Set<number>();
 private history:{moved:number[];anchor:number;tip:number;before:Piece}[]=[];
 private stretch?:{a:number;b:number;span:number};
 get canUndo(){return this.history.length>0 && !this.grips.size;}
 get pulling(){return !!this.stretch;}
 owner(i:number){return this.views[i].parent as Piece;}
 private alignHandles(){
  this.handles.forEach((h,i)=>{
   const part=this.owner(i);
   h.position.copy(part.at(this.centers[i]));
   h.quaternion.copy(part.quaternion);
   h.scale.copy(part.scale);
  });
 }
 private drive(piece:Piece,i:number){
  const h=this.handles[i];
  piece.quaternion.copy(h.quaternion);
  piece.position.copy(piece.pivot).sub(this.centers[i]).multiplyScalar(piece.scale.x)
   .applyQuaternion(piece.quaternion).add(h.position);
 }
 private separate(parent:Piece,ids:number[]){
  const piece=new Piece();
  piece.pivot.copy(this.centers[ids[0]]);
  piece.position.copy(parent.at(piece.pivot));
  piece.quaternion.copy(parent.quaternion);
  piece.scale.copy(parent.scale);
  parent.ids=parent.ids.filter(i=>!ids.includes(i));
  this.join(piece,ids);
  this.pieces.add(piece);
  // Retain older joins wholly inside either half, discard broken ones.
  this.history=this.history.filter(step=>{
   if(step.anchor<0){
    step.moved=step.moved.filter(i=>this.owner(i)===this.dock);
    return step.moved.length>0;
   }
   const group=this.owner(step.tip);
   if(this.owner(step.anchor)!==group)return false;
   step.moved=step.moved.filter(i=>this.owner(i)===group);
   return true;
  });
  return piece;
 }
 undo(){
  if(!this.canUndo)return false;
  const step=this.history.pop()!;
  const group=this.owner(step.moved[0]);
  const part=this.separate(group,step.moved);
  part.position.copy(step.before.at(part.pivot));
  part.quaternion.copy(step.before.quaternion);
  // Leave a visible gap even if the original release was dead-centre.
  const delta=part.position.clone().sub(group.at(part.pivot));
  if(delta.length()<.055){
   if(delta.length()<.001)delta.set(0,1,0);
   part.position.copy(group.at(part.pivot)).add(delta.setLength(.065));
  }
  this.lift(part);
  this.alignHandles();
  return true;
 }
 private lift(part:Piece){
  const bottom=new Box3().setFromObject(part).min.y;
  if(bottom<this.height)part.position.y+=this.height-bottom;
 }
 // Replay joins in order, skipping the edge that would connect the
 // two hands. Later attachments stay with their actual contact side.
 private splitSide(group:Piece,a:number,b:number){
  const roots=this.centers.map((_,i)=>i);
  const root=(i:number)=>{
   while(roots[i]!==i){roots[i]=roots[roots[i]];i=roots[i];}
   return i;
  };
  for(const step of this.history){
   if(step.anchor<0||this.owner(step.anchor)!==group)continue;
   const x=root(step.tip),y=root(step.anchor);
   if((root(a)===x&&root(b)===y)||(root(a)===y&&root(b)===x))continue;
   roots[x]=y;
  }
  return group.ids.filter(i=>root(i)===root(b));
 }
 tick(active:Set<number>){
  if(!active.size&&!this.grips.size)return {hand:undefined,target:undefined};
  const previous=new Set([...this.grips].map(i=>this.owner(i)));
  for(const i of this.grips)if(!active.has(i))this.grips.delete(i);
  for(const i of active)this.grips.add(i);
  const held=new Set<Piece>();
  let stretching=false;
  for(const i of this.grips){
   let group=this.owner(i);
   if(group===this.dock){
    // A brief touch leaves the fixture undisturbed.
    if(this.handles[i].position.distanceTo(group.at(this.centers[i]))<.04)continue;
    group=this.separate(group,[i]);
   }
   if(held.has(group)){
    const a=[...this.grips].find(j=>this.owner(j)===group)!;
    const span=this.handles[a].position.distanceTo(this.handles[i].position);
    if(this.stretch?.a!==a||this.stretch.b!==i)this.stretch={a,b:i,span};
    if(span-this.stretch.span<.05){stretching=true;continue;}
    // Cut the last join separating the two grips, preserving subassemblies.
    group=this.separate(group,this.splitSide(group,a,i));
   }
   this.drive(group,i);
   held.add(group);
  }
  if(!stretching)this.stretch=undefined;
  for(const part of previous){
   if(part!==this.dock&&!held.has(part)&&this.pieces.has(part))this.release(part,held);
  }
  this.alignHandles();
  const hand=held.values().next().value;
  const target=hand?this.preview(hand,held):undefined;
  return {hand,target};
 }
 private join(piece:Piece,ids:number[]){
  for(const i of ids){
   const view=this.views[i];
   piece.add(view);
   view.position.copy(piece.pivot).negate();
   piece.ids.push(i);
  }
 }
 preview(hand:Piece,held:Set<Piece>){
  const adjacent=new Set<number>();
  for(const id of hand.ids)for(const j of this.graph[id])adjacent.add(j);
  let best:Piece|undefined, distance=.032;
  for(const target of [...this.pieces,this.dock]){
   if(target===hand||held.has(target))continue;
   const home=target===this.dock;
   if(!home&&!target.ids.some(i=>adjacent.has(i)))continue;
   // Check every member so rotating a long group cannot teleport its far end.
   const error=Math.max(...hand.ids.map(i=>hand.at(this.centers[i]).distanceTo(target.at(this.centers[i]))));
   if(error<distance){best=target;distance=error;}
  }
  this.views.forEach((view,i)=>{
   const parent=view.parent;
   view.material.emissive.setHex(parent===hand?0x183957:parent===best?0x008448:adjacent.has(i)?0x995000:0);
  });
  return best;
 }
 release(hand:Piece,held:Set<Piece>){
  const target=this.preview(hand,held);
  this.views.forEach(v=>v.material.emissive.setHex(0));
  if(target){
   const before=new Piece();
   before.position.copy(hand.position);before.pivot.copy(hand.pivot);
   before.quaternion.copy(hand.quaternion);before.scale.copy(hand.scale);
   const anchor=target===this.dock?-1:target.ids.find(j=>hand.ids.some(i=>this.graph[i].has(j)))!;
   const tip=anchor<0?hand.ids[0]:hand.ids.find(i=>this.graph[i].has(anchor))!;
   this.history.push({moved:[...hand.ids],anchor,tip,before});
   this.join(target,hand.ids);
   this.pieces.delete(hand);
  }else{
   this.lift(hand);
  }
  return target;
 }
}
