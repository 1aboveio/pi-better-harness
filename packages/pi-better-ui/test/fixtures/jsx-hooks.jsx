import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";

const Mode = createContext(false);
function Summary({ count, audit }) {
  const share = useContext(Mode);
  useEffect(() => () => audit.unmount++, [audit]);
  return <p aria-label="Summary">{share ? `${count * 25}%` : `${count} matches`}</p>;
}

export default function Answer({ data }) {
  const [query, setQuery] = useState("");
  const [share, toggle] = useReducer(value => !value, false);
  const [show, flip] = useReducer(value => !value, true);
  const audit = useRef({ runs: 0, cleanups: 0, unmount: 0, layout: 0, clicks: 0 }).current;
  const field = useRef(null);
  const switchMode = useCallback(() => { audit.clicks++; toggle(); }, [audit]);
  const initialCallback = useRef(switchMode);
  const count = useMemo(() => { audit.runs++; return data.filter(value => value.startsWith(query)).length; }, [query, data]);
  const [committed, setCommitted] = useState("");
  useLayoutEffect(() => { audit.layout++; setCommitted(`${field.current === null}:${count}`); }, [count]);
  useEffect(() => () => audit.cleanups++, [query]);
  return <main>
    <label>Filter<input value={query} onInput={setQuery} ref={field}/></label>
    <button onClick={switchMode}>Switch units</button><button onClick={flip}>Toggle summary</button>
    {show && <Mode.Provider value={share}><Summary count={count} audit={audit}/></Mode.Provider>}
    <output aria-label="Audit">{`${audit.runs}/${audit.cleanups}/${audit.unmount}/${audit.clicks}/${initialCallback.current === switchMode}/${committed}`}</output>
  </main>;
}
