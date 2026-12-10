export function mountExperiments({content, controls}) {
  const tab = location.pathname.split("/")[2] || "replay";
  const nav = document.createElement("nav");
  nav.className = "tabs";
  nav.setAttribute("aria-label", "Experiments pages");
  const params = new URLSearchParams(location.search);
  for (const [id, label] of [["replay", "Replay"], ["datasets", "Datasets"], ["results", "Results"], ["history", "History"]]) {
    const link = document.createElement("a");
    link.textContent = label;
    link.href = `/experiments/${id}${location.search}`;
    if (tab === id) link.setAttribute("aria-current", "page");
    nav.append(link);
  }
  controls.append(nav);
  const heading = document.createElement("h2");
  heading.textContent = nav.querySelector('[aria-current="page"]').textContent;
  content.append(heading);
  if (tab === "replay" && params.get("candidate")) {
    const selection = document.createElement("p");
    selection.textContent = `Candidate: ${params.get("candidate")}`;
    content.append(selection);
  }
}
