'use strict';

const dgram = require('dgram');

// The service a device with Wireless debugging on announces (see .homeycompose/discovery).
const SERVICE = '_adb-tls-connect._tcp.local';
const MDNS = { address: '224.0.0.251', port: 5353 };
const TYPE_A = 1;
const TYPE_PTR = 12;
const TYPE_SRV = 33;
const CLASS_IN_UNICAST = 0x8001; // "QU": answer straight to us, no need to join the group

function encodeName(name) {
  const parts = name.split('.').filter(Boolean).map((label) => {
    const bytes = Buffer.from(label, 'utf8');
    return Buffer.concat([Buffer.from([bytes.length]), bytes]);
  });
  return Buffer.concat([...parts, Buffer.from([0])]);
}

function encodeQuery(name, type) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(1, 4); // one question
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(type, 0);
  tail.writeUInt16BE(CLASS_IN_UNICAST, 2);
  return Buffer.concat([header, encodeName(name), tail]);
}

/** @returns {{ name: string, end: number }} end = offset after the name at `offset` */
function readName(buf, offset) {
  const labels = [];
  let end = -1;
  let hops = 0;
  for (;;) {
    if (offset >= buf.length) throw new Error('name runs past the packet');
    const len = buf[offset];
    if (len === 0) {
      if (end < 0) end = offset + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) { // pointer to an earlier name
      if (end < 0) end = offset + 2;
      offset = ((len & 0x3f) << 8) | buf[offset + 1];
      if (++hops > 20) throw new Error('name loops');
    } else {
      labels.push(buf.toString('utf8', offset + 1, offset + 1 + len));
      offset += 1 + len;
    }
  }
  return { name: labels.join('.'), end };
}

/** @returns {Array<{ name, type, target?, port?, address? }>} the PTR, SRV and A records */
function parseRecords(buf) {
  const records = [];
  let offset = 12;
  for (let i = buf.readUInt16BE(4); i > 0; i--) offset = readName(buf, offset).end + 4;
  const count = buf.readUInt16BE(6) + buf.readUInt16BE(8) + buf.readUInt16BE(10);
  for (let i = 0; i < count; i++) {
    const { name, end } = readName(buf, offset);
    const type = buf.readUInt16BE(end);
    const length = buf.readUInt16BE(end + 8);
    const data = end + 10;
    if (type === TYPE_PTR) records.push({ name, type, target: readName(buf, data).name });
    if (type === TYPE_SRV) records.push({ name, type, port: buf.readUInt16BE(data + 4), target: readName(buf, data + 6).name });
    if (type === TYPE_A && length === 4) records.push({ name, type, address: [...buf.subarray(data, data + 4)].join('.') });
    offset = data + length;
  }
  return records;
}

/**
 * Asks the device itself which port Wireless debugging is on right now (mDNS), instead of
 * relying on what Homey remembers from earlier announcements.
 * The question goes to the mDNS group and straight to the device; answers come back to us.
 *
 * @param {object} opts
 * @param {string} opts.host IP address of the device
 * @param {string} [opts.serial] also accept an answer from another address with this serial
 * @param {number} [opts.timeout=1500]
 * @param {Array<{ address, port }>} [opts.targets] where to ask (the tests use their own)
 * @returns {Promise<Array<{ host: string, port: number }>>} empty when nobody answered
 */
function queryAdbPort({ host, serial, timeout = 1500, targets }) {
  return new Promise((resolve) => {
    const found = new Map();
    const asked = new Set();
    let socket;
    let timer;
    const finish = () => {
      clearTimeout(timer);
      try { socket.close(); } catch (err) { /* already closed */ }
      resolve([...found.values()]);
    };
    try {
      socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch (err) {
      resolve([]);
      return;
    }
    const to = targets || [MDNS, { address: host, port: MDNS.port }];
    const ask = (name, type) => to.forEach(({ address, port }) => socket.send(encodeQuery(name, type), port, address, () => {}));
    socket.on('error', finish);
    socket.on('message', (message, remote) => {
      let records;
      try {
        records = parseRecords(message);
      } catch (err) {
        return;
      }
      const ours = (name) => name.endsWith(SERVICE) && (remote.address === host || Boolean(serial && name.includes(serial)));
      for (const record of records) {
        if (record.type === TYPE_SRV && ours(record.name)) {
          const a = records.find((r) => r.type === TYPE_A && r.name === record.target);
          const address = remote.address === host || !a ? remote.address : a.address;
          found.set(`${address}:${record.port}`, { host: address, port: record.port });
        }
        // Only the name came back: ask for its port.
        if (record.type === TYPE_PTR && record.name === SERVICE && ours(record.target) && !asked.has(record.target)
          && !records.some((r) => r.type === TYPE_SRV && r.name === record.target)) {
          asked.add(record.target);
          ask(record.target, TYPE_SRV);
        }
      }
      // The device has one such service: its answer is all there is to wait for.
      if (found.size) {
        clearTimeout(timer);
        timer = setTimeout(finish, 100);
      }
    });
    socket.bind(0, () => {
      ask(SERVICE, TYPE_PTR);
      timer = setTimeout(finish, timeout);
    });
  });
}

module.exports = { queryAdbPort, encodeName, SERVICE };
