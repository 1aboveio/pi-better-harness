(() => {
  const openSocket = window.WebSocket;
  const request = window.fetch.bind(window);
  let socket;
  let pending;
  let holdNext;
  const probe = window.resultReconnect = {
    epoch: 0,
    readyVersion: 0,
    heldEpoch: 0,
    settled: null,
    deletes: 0,
    posts: [],
    selections: [],
    hold(phase = "request") {
      holdNext = phase;
      probe.heldEpoch = 0;
      probe.settled = null;
    },
    disconnect() { socket.close(); },
    release(outcome) { void pending(outcome); },
  };

  window.WebSocket = class extends openSocket {
    constructor(...args) {
      super(...args);
      socket = this;
      this.addEventListener("message", ({ data }) => {
        const event = JSON.parse(data);
        if (event.kind === "ready") {
          probe.epoch = event.connectionVersion;
          probe.readyVersion = event.selectionVersion;
        } else if (event.kind === "selection") {
          probe.selections.push([event.connectionVersion, event.selectionVersion]);
        }
      });
    }
  };

  window.fetch = (url, options) => {
    if (options?.method === "DELETE") ++probe.deletes;
    if (!url.endsWith("/selection")) return request(url, options);
    const { connectionVersion, rows } = JSON.parse(options.body);
    probe.posts.push([connectionVersion, rows]);
    if (!holdNext) return request(url, options);
    const forwarded = holdNext === "response" ? request(url, options) : null;
    forwarded?.catch(() => {});
    holdNext = undefined;
    probe.heldEpoch = connectionVersion;
    return new Promise((resolve, reject) => {
      pending = async outcome => {
        let settled;
        try {
          if (outcome === "rejected") throw new TypeError("Fixture transport closed");
          const response = await (forwarded ?? request(url, options));
          settled = response.status;
          resolve(response);
        } catch (error) {
          settled = "rejected";
          reject(error);
        }
        // Publish the observation after the page has processed the promise completion.
        setTimeout(() => { probe.settled = settled; }, 0);
      };
    });
  };
})();
