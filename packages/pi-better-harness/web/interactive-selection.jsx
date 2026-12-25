import { Component, Fragment, useId, useMemo, useState } from "react";
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronRight, ListChecks, Search, X } from "lucide-react";
import { Alert, Badge, Button, Checkbox, Collapsible, Empty, Field, FieldLabel, Input, RadioGroup, RadioGroupItem, Table, Tooltip } from "./ui/selection-controls.jsx";

const normalize = text => text.normalize("NFKC").toLowerCase();
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function IconButton({ label, icon: Icon, render, ...props }) {
  return <Tooltip.Root>
    <Tooltip.Trigger render={render ?? <Button variant="ghost" />} aria-label={label} {...props}>
      <Icon aria-hidden="true" />
    </Tooltip.Trigger>
    <Tooltip.Portal><Tooltip.Positioner sideOffset={5}><Tooltip.Popup className="selection-tooltip">{label}</Tooltip.Popup></Tooltip.Positioner></Tooltip.Portal>
  </Tooltip.Root>;
}

function Fields({ row, fields, onChange, disabled }) {
  const prefix = useId();
  return <fieldset disabled={disabled}>
    <legend>Fields for {row.cells[0]}</legend>
    <div className="selection-fields">{row.fields.map((field, index) => {
      const id = `${prefix}-${index}`;
      return <Field key={field}>
        <Checkbox id={id} checked={fields.includes(field)} onCheckedChange={checked => onChange(checked ? [...fields, field] : fields.filter(f => f !== field))} disabled={disabled} />
        <FieldLabel htmlFor={id}>{field}</FieldLabel>
      </Field>;
    })}</div>
  </fieldset>;
}

function SelectionPanel({ present, pending, answer, error }) {
  const heading = useId();
  const { initial, columns, rows, details, selectable } = present;
  const [query, setQuery] = useState(initial.query);
  const [sort, setSort] = useState(initial.sort);
  const [selected, setSelected] = useState(initial.selected);
  const [fields, setFields] = useState(initial.fields);
  const [expanded, setExpanded] = useState(initial.expanded);
  const index = useMemo(() => rows.map((row, index) => ({ ...row, index, search: normalize(row.cells.join("\n")) })), [rows]);
  const ordered = useMemo(() => sort ? [...index].sort((a, b) =>
    collator.compare(a.cells[sort.column], b.cells[sort.column]) * (sort.descending ? -1 : 1)) : index, [index, sort]);
  const visible = useMemo(() => {
    const term = normalize(query.trim());
    return ordered.filter(row => row.search.includes(term));
  }, [ordered, query]);
  const selectedRow = selected === undefined ? undefined : visible.find(row => row.key === selected);
  const columnCount = columns.length + (selectable ? 1 : 0) + (details.length ? 1 : 0);
  const confirmLabel = !selectable ? "This view has no stable row identifiers." :
    selectedRow ? [selected, ...fields].join(" · ") : selected === undefined ? "Choose a row to continue." : "Clear the filter to use your selected row.";
  function keydown(event) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      if (event.key === "Enter") event.preventDefault();
      return;
    }
    if (event.key === "Escape" && !pending) {
      event.stopPropagation();
      answer("cancel");
    }
  }
  return <section className="selection-panel" aria-labelledby={heading} aria-busy={pending} onKeyDown={keydown}>
    <header className="selection-header">
      <div><h2 id={heading}>{present.title}</h2><p>{present.source} · <time dateTime={present.readAt}>{new Date(present.readAt).toLocaleString()}</time></p></div>
      <Badge>{visible.length} of {rows.length}</Badge>
    </header>
    <div className="selection-search">
      <Search aria-hidden="true" />
      <Input autoFocus aria-label="Search results" placeholder="Search results…" value={query} onChange={e => setQuery(e.target.value)} />
      {query && <IconButton label="Clear search" icon={X} onClick={event => {
        event.currentTarget.parentElement.querySelector("input").focus();
        setQuery("");
      }} />}
    </div>
    <div className="selection-results">
      {!visible.length ? <Empty><p>{rows.length ? "No results match your search." : "No results available."}</p>
        {query && <Button onClick={() => setQuery("")}>Clear filter</Button>}</Empty> :
        <RadioGroup aria-label="Choose a result" value={selected ?? null} disabled={pending} onValueChange={value => {
          if (selected !== value) { setSelected(value); setFields([]); }
        }}>
          <Table role="table" aria-labelledby={heading}>
            <thead role="rowgroup"><tr role="row">
              {selectable && <th scope="col" role="columnheader" aria-label="Select" />}
              {columns.map(({ field, label }, column) => {
                const active = sort?.column === column;
                const Icon = active ? sort.descending ? ArrowDown : ArrowUp : ArrowUpDown;
                return <th key={field} scope="col" role="columnheader" aria-sort={active ? sort.descending ? "descending" : "ascending" : undefined}>
                  <Button variant="ghost" onClick={() => setSort({ column, descending: active && !sort.descending })}
                    aria-label={`Sort by ${label}`}>{label}<Icon aria-hidden="true" /></Button>
                </th>;
              })}
              {details.length > 0 && <th scope="col" role="columnheader" aria-label="Details" />}
            </tr></thead>
            {visible.map(row => {
              const detailKey = row.key ?? row.index;
              const open = details.length > 0 && expanded === detailKey;
              const checked = selected !== undefined && row.key === selected;
              return <Collapsible.Root key={row.index} render={<tbody role="rowgroup" />} open={open}
                onOpenChange={value => setExpanded(value ? detailKey : undefined)}>
                <tr role="row" data-selected={checked || undefined}>
                  {selectable && <td role="cell" className="selection-pick"><RadioGroupItem value={row.key} aria-label={`Select ${row.cells[0]} (${row.key})`} /></td>}
                  {row.cells.map((cell, column) => <td role="cell" key={columns[column].field}>
                    <span className="selection-column-label" aria-hidden="true">{columns[column].label}</span>{cell}
                  </td>)}
                  {details.length > 0 && <td role="cell" className="selection-details">
                    <IconButton label={`Details for ${row.cells[0]}`} icon={ChevronRight} render={<Collapsible.Trigger render={<Button variant="ghost" />} />} />
                  </td>}
                </tr>
                {details.length > 0 && <Collapsible.Panel render={<tr role="row" className="selection-detail-row" />}>
                  <td role="cell" colSpan={columnCount}><dl>{row.details.map((detail, i) => <Fragment key={details[i]}><dt>{details[i]}</dt><dd>{detail}</dd></Fragment>)}</dl></td>
                </Collapsible.Panel>}
                {checked && row.fields.length > 0 && <tr role="row" className="selection-field-row"><td role="cell" colSpan={columnCount}>
                  <Fields row={row} fields={fields} onChange={setFields} disabled={pending} />
                </td></tr>}
              </Collapsible.Root>;
            })}
          </Table>
        </RadioGroup>}
    </div>
    {error && <Alert>{error}</Alert>}
    <footer className="selection-footer">
      <p role="status">{selectedRow && <span>Use in next question</span>}{confirmLabel}</p>
      <div className="selection-actions">
        <Button disabled={pending} onClick={() => answer("cancel")}>Cancel</Button>
        {selectable && <Button variant="default" disabled={pending || !selectedRow} onClick={() => answer("continue", selectedRow, fields)}>
          {pending ? "Waiting for Pi…" : "Use selection"}
        </Button>}
      </div>
    </footer>
  </section>;
}

class SelectionBoundary extends Component {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { this.props.onFailure(); }
  render() { return this.state.failed ? null : this.props.children; }
}

export function InteractiveSelection({ selection }) {
  if (!selection) return null;
  const { available, present, opening, notice, error, open, failed, pending, answer } = selection;
  if (present) return <div className="chat-selection"><Tooltip.Provider>
    <SelectionBoundary key={`${present.view}/${present.epoch}`} onFailure={failed}>
      <SelectionPanel present={present} pending={pending} answer={answer} error={error} />
    </SelectionBoundary>
  </Tooltip.Provider></div>;
  if (!available && !notice && !error && !opening) return null;
  return <div className="chat-selection selection-entry">
    {available?.status === "available" && <Button disabled={opening} onClick={open}><ListChecks aria-hidden="true" />{opening ? "Opening…" : "Choose here"}</Button>}
    {available?.status === "claimed" && !opening && <p role="status">Selection is open in another window.</p>}
    {notice && <p role="status">{notice}</p>}
    {error && <Alert>{error}</Alert>}
  </div>;
}
