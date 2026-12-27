import { useState, useRef } from "react";

export default function Graph() {
  const [node, setNode] = useState([30, 30]);
  const [camera, setCamera] = useState({ x: 20, y: 20, scale: 1.5 });
  const [hover, setHover] = useState(false);
  const [selected, setSelected] = useState(false);
  const [moving, setMoving] = useState("");
  const drag = useRef(null);
  function begin(kind, event) {
    drag.current = { kind, pointerId: event.pointerId, x: event.x, y: event.y, camera, node };
    setMoving(kind);
  }
  function move(event) {
    const start = drag.current;
    if (!start || start.pointerId !== event.pointerId) return;
    if (start.kind === "node") setNode([Math.round(event.parentX), Math.round(event.parentY)]);
    else setCamera({ ...start.camera, x: start.camera.x + event.x - start.x, y: start.camera.y + event.y - start.y });
  }
  function stop() { drag.current = null; setMoving(""); }
  function cancel() { stop(); setSelected(false); setHover(false); }
  return <section>
    <svg aria-label="Graph" width={480} height={320} viewBox="0 0 240 160" onWheel={() => setCamera(value => ({ ...value, scale: 2 }))}>
      <defs><marker id="arrow" viewBox="0 0 10 10" markerWidth={6} markerHeight={6} refX={9} refY={5} orient="auto">
        <path d="M 0 0 L 10 5 L 0 10 Z" fill="black"/>
      </marker></defs>
      <rect aria-label="Canvas" width={240} height={160} fill="#eeeeee" onPointerDown={e => begin("pan", e)}
        onPointerMove={move} onPointerUp={stop} onPointerCancel={cancel}/>
      <g transform={`translate(${camera.x} ${camera.y}) scale(${camera.scale})`}>
        <line x1={node[0]} y1={node[1]} x2={95} y2={55} stroke="black" markerEnd="url(#arrow)"/>
        <circle aria-label="Movable node" cx={node[0]} cy={node[1]} r={8} fill={selected ? "red" : "green"}
          onClick={() => setSelected(true)} onPointerEnter={() => setHover(true)} onPointerLeave={() => setHover(false)}
          onPointerDown={e => begin("node", e)} onPointerMove={move} onPointerUp={stop} onPointerCancel={cancel}/>
        <text x={5} y={12}>Origin</text><rect x={96} y={48} width={12} height={12} fill="navy"/>
      </g>
    </svg>
    <output aria-label="Graph state">{`${hover}/${selected}/${moving || "idle"}/${node.join(",")}/${camera.x},${camera.y},${camera.scale}`}</output>
  </section>;
}
