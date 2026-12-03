'use strict';

const net = require('net');

// Wireless debugging listens on a port the Android kernel picks at random
// (ip_local_port_range, normally 32768-60999; a little margin on both sides).
const FIRST_PORT = 30000;
const LAST_PORT = 61000;

/** @returns {Promise<'open'|'closed'|'silent'>} */
function knock(host, port, timeout) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeout, () => done('silent'));
    socket.once('connect', () => done('open'));
    socket.once('error', (err) => done(err.code === 'ECONNREFUSED' ? 'closed' : 'silent'));
  });
}

/**
 * Looks which ports in the Wireless debugging range accept a connection.
 * For when the device does not announce its port (or Homey remembers an old one).
 * A device that is on answers "closed" within milliseconds, so this takes seconds.
 *
 * @param {string} host
 * @param {object} [opts]
 * @param {number} [opts.from] first port, to continue a search that ran out of time
 * @param {number} [opts.maxTime=12000] stop after this many ms
 * @returns {Promise<{ open: number[], next: number|null, blocked: boolean }>} next = where to
 *   continue, null when the whole range was checked; blocked = stopped early because most
 *   attempts got no answer at all (device gone, or a router that drops port scans)
 */
async function findOpenPorts(host, { from = FIRST_PORT, to = LAST_PORT, concurrency = 128, timeout = 700, maxTime = 12000, max = 8 } = {}) {
  const open = [];
  const deadline = Date.now() + maxTime;
  let next = Math.max(from, 1);
  let answered = 0;
  let silent = 0;
  let gaveUp = false;
  const worker = async () => {
    while (next <= to && open.length < max && !gaveUp && Date.now() < deadline) {
      const port = next++;
      const result = await knock(host, port, timeout);
      if (result === 'open') open.push(port);
      if (result === 'silent') silent++; else answered++;
      // Mostly silence: the device is off or away, or a router drops the attempts
      // (port scan protection). No point in going on, and going on floods that router's log.
      if (silent >= concurrency && silent > answered) gaveUp = true;
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return { open: open.sort((a, b) => a - b), next: gaveUp || next > to ? null : next, blocked: gaveUp };
}

module.exports = { findOpenPorts, FIRST_PORT, LAST_PORT };
