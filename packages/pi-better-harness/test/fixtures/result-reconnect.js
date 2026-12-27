(() => {
  const openSocket = window.WebSocket;
  const request = window.fetch.bind(window);
  let socket;
  let pending;
  let holdNext = false;
  const probe = window.resultReconnect = {
    epoch: 0,
    heldEpoch: 0,
    settled: null,
    deletes: 0,
    hold() {
      holdNext = true;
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
        if (event.kind === "ready") probe.epoch = event.connectionVersion;
      });
    }
  };

  window.fetch = (url, options) => {
    if (options?.method === "DELETE") ++probe.deletes;
    if (!holdNext || !url.endsWith("/selection")) return request(url, options);
    holdNext = false;
    probe.heldEpoch = JSON.parse(options.body).connectionVersion;
    return new Promise((resolve, reject) => {
      pending = async outcome => {
        let settled;
        try {
          if (outcome === "rejected") throw new TypeError("Fixture transport closed");
          const response = await request(url, options);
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
