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
