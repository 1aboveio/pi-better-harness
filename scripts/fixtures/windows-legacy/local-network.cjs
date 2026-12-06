const dgram = require('node:dgram');
const net = require('node:net');
const { once } = require('node:events');

async function listen() {
    const endpoints = [];
    try {
        for (const host of ['127.0.0.1', '::1']) {
            for (const protocol of ['tcp', 'udp']) {
                const endpoint = { protocol, host, received: 0 };
                const tcp = protocol === 'tcp';
                const socket = tcp ? net.createServer(peer => {
                    endpoint.received++;
                    peer.on('error', () => {});
                    peer.end('connected');
                }) : dgram.createSocket(host === '::1' ? 'udp6' : 'udp4');
                if (!tcp) socket.on('message', (data, remote) => {
                    if (data.toString() === 'probe') {
                        endpoint.received++;
                        socket.send('connected', remote.port, remote.address);
                    }
                });
                const ready = once(socket, 'listening');
                if (tcp) socket.listen(0, host);
                else socket.bind(0, host);
                await ready;
                endpoints.push(Object.assign(endpoint, { port: socket.address().port, close: () => socket.close() }));
            }
        }
        return endpoints;
    } catch (error) {
        for (const endpoint of endpoints) endpoint.close();
        throw error;
    }
}

function connect({ protocol, host, port }) {
    return new Promise(resolve => {
        const tcp = protocol === 'tcp';
        const socket = tcp ? new net.Socket() : dgram.createSocket(host === '::1' ? 'udp6' : 'udp4');
        let finished = false;
        function finish(result) {
            if (finished) return;
            finished = true;
            clearTimeout(timeout);
            if (tcp) socket.destroy();
            else socket.close();
            resolve(result);
        }
        const timeout = setTimeout(() => finish('timeout'), 4000);
        socket.once('error', error => finish(error.code));
        socket.once(tcp ? 'data' : 'message', data => finish(data.toString()));
        if (tcp) socket.connect(port, host);
        else socket.send('probe', port, host, error => { if (error) finish(error.code); });
    });
}

module.exports = { listen, connect };
