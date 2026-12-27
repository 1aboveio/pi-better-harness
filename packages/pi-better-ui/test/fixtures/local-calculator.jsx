import { useState } from "react";

export default function Calculator({ data }) {
  const [people, setPeople] = useState(data.rows[0][0]);
  const [reserve, setReserve] = useState(false);
  const [unit, setUnit] = useState("g");
  const grams = Number(people) * (Number(data.rows[0][1]) + (reserve ? 20 : 0));
  return <section>
    <label>Guests <input type="number" aria-label="Guests" value={people} onInput={setPeople} /></label>
    <label>Reserve <input type="checkbox" aria-label="Reserve" checked={reserve} onChange={setReserve} /></label>
    <label>Unit <select aria-label="Unit" value={unit} onChange={setUnit}><option value="g">Grams</option><option value="kg">Kilograms</option></select></label>
    <button onClick={() => setPeople(String(Number(people) + 1))}>Add a guest</button>
    <output aria-label="Purchase amount">{unit === "g" ? grams : grams / 1000} {unit}</output>
  </section>;
}
