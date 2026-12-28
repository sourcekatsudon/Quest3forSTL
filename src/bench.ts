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
  });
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
   this.join(target,hand.ids);
   this.pieces.delete(hand);
  }else{
   const bottom=new Box3().setFromObject(hand).min.y;
   if(bottom<this.height)hand.position.y+=this.height-bottom;
  }
  return target;
 }
}
