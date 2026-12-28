import {it,expect} from 'vitest';
import {BoxGeometry, Mesh, Vector3, SphereGeometry} from 'three';
import {Bench,contacts} from '../src/bench';

const block=(x:number)=>new BoxGeometry(.05,.05,.05).translate(x,0,0);
it('uses surface distances, including clearance and overlapping empty bounds',()=>{
 const graph=contacts([block(0),block(.05),block(-.0501),block(.1005)]);
 expect([...graph[0]]).toEqual([1,2]);
 expect(graph[3].size).toBe(0);
 expect(contacts([new SphereGeometry(.1),block(0)])[0].size).toBe(0);
});
it('highlights neighbours and excludes held targets and distant releases',()=>{
 const b=new Bench([0,.05,.10].map(x=>new Mesh(block(x))),new Vector3(),0);
 const [a,c,d]=b.pieces;
 expect(b.preview(a,new Set())).toBeUndefined();
 expect(b.views[1].material.emissive.getHex()).toBeTruthy();
 expect(b.views[2].material.emissive.getHex()).toBe(0);
 a.position.copy(c.at(a.pivot));
 expect(b.release(a,new Set([c]))).toBeUndefined();
 a.position.copy(d.at(a.pivot)).addScalar(.001);
 c.position.y+=1;
 expect(b.release(a,new Set())).toBeUndefined();
});
it('moves rotated groups rigidly and docks at the original relative positions',()=>{
 const b=new Bench([-.05,0,.05].map(x=>new Mesh(block(x))),new Vector3(),.45);
 const [a,c,d]=b.pieces;
 c.rotation.z=.68;
 a.position.copy(c.at(a.pivot)).x+=.01;
 expect(b.release(a,new Set())).toBe(c);
 c.rotation.x=.71;c.position.y+=.1;
 d.position.copy(c.at(d.pivot));
 expect(b.release(d,new Set())).toBe(c);
 expect(b.pieces.size).toBe(1);
 c.position.copy(b.dock.at(c.pivot));c.quaternion.copy(b.dock.quaternion);
 expect(b.release(c,new Set())).toBe(b.dock);
 expect(b.pieces.size).toBe(0);
 b.views.forEach((v,i)=>expect(v.localToWorld(b.centers[i].clone()).distanceTo(b.dock.at(b.centers[i]))).toBeLessThan(1e-7));
});

function pair(){
 const b=new Bench([-.025,.025].map(x=>new Mesh(block(x))),new Vector3(),0);
 const [a,c]=b.handles;
 const two=new Set([0,1]),one=new Set([0]),none=new Set<number>();
 b.tick(one);
 a.position.copy(b.owner(1).at(b.centers[0]));
 b.tick(one);b.tick(none);
 expect(b.pieces.size).toBe(1);
 return {b,a,c,two,one,none};
}
it('moves and turns the whole group from the newly joined side',()=>{
 const {b,a,c,one}=pair();
 a.position.y+=.2;a.rotation.z=Math.PI/2;
 b.tick(one);
 expect(c.position.y-a.position.y).toBeCloseTo(.05*b.scaleFactor);
 expect(b.undo()).toBe(false);
});
it('keeps both grips during a pull and does not instantly reattach',()=>{
 const {b,a,c,two,one,none}=pair();
 b.tick(one);b.tick(two);
 c.position.x+=.02;b.tick(two);
 expect(b.pieces.size).toBe(1);
 c.position.x+=.06;b.tick(two);
 expect(b.pieces.size).toBe(2);
 a.position.y+=.1;c.position.y+=.2;b.tick(two);
 expect(c.position.y-a.position.y).toBeCloseTo(.1);
 b.tick(none);
 expect(b.pieces.size).toBe(2);
 expect(b.canUndo).toBe(false);
});
it('undoes docking then a join, retaining the subassembly until the second undo',()=>{
 const {b,a,one,none}=pair();
 a.position.copy(b.dock.at(b.centers[0]));b.tick(one);b.tick(none);
 expect(b.dock.ids.length).toBe(2);
 expect(b.undo()).toBe(true);
 expect(b.pieces.size).toBe(1);
 expect(b.dock.ids).toEqual([]);
 expect(b.undo()).toBe(true);
 expect(b.pieces.size).toBe(2);
 expect(b.undo()).toBe(false);
});
it('removes just the selected docked part and permits reassembly',()=>{
 const {b,a,one,none}=pair();
 const dock=b.dock.at(b.centers[0]);
 a.position.copy(dock);b.tick(one);b.tick(none);
 a.position.y+=.02;b.tick(one);b.tick(none);
 expect(b.dock.ids.length).toBe(2);
 a.position.y+=.06;b.tick(one);b.tick(none);
 expect(b.dock.ids).toEqual([1]);
 expect(b.owner(0)).not.toBe(b.dock);
 a.position.copy(dock);b.tick(one);b.tick(none);
 expect(b.pieces.size).toBe(0);
});
it('keeps a later attachment with its contact side when cutting an earlier joint',()=>{
 const b=new Bench([-.05,0,.05].map(x=>new Mesh(block(x))),new Vector3(),0);
 const [a,c,d]=b.handles;
 for(const id of [1,2]){
  b.handles[id].position.copy(b.owner(0).at(b.centers[id]));
  b.tick(new Set([id]));b.tick(new Set());
 }
 expect(b.pieces.size).toBe(1);
 const both=new Set([0,1]);
 b.tick(both);
 c.position.x+=.07;
 b.tick(both);
 expect(b.owner(1)).toBe(b.owner(2));
 expect(b.owner(0)).not.toBe(b.owner(1));
 expect(d.position.x-a.position.x).toBeCloseTo(.1*b.scaleFactor+.07);
 b.tick(new Set());
 expect(b.undo()).toBe(true);
 expect(b.pieces.size).toBe(3);
});
