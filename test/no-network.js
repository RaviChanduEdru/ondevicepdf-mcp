// Preload (node --import) that makes every network API throw and records the
// attempt. Used by zero-egress.test.js to prove the tools never reach out.
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import dgram from 'node:dgram';

const attempts = [];
globalThis.__networkAttempts = attempts;

function block(name) {
  return function blocked(...args) {
    attempts.push(name);
    throw new Error(`Network use blocked in zero-egress test: ${name}`);
  };
}

net.Socket.prototype.connect = block('net.Socket.connect');
net.connect = block('net.connect');
net.createConnection = block('net.createConnection');
tls.connect = block('tls.connect');
http.request = block('http.request');
http.get = block('http.get');
https.request = block('https.request');
https.get = block('https.get');
dns.lookup = block('dns.lookup');
dns.resolve = block('dns.resolve');
dns.promises.lookup = block('dns.promises.lookup');
dns.promises.resolve = block('dns.promises.resolve');
dgram.createSocket = block('dgram.createSocket');
globalThis.fetch = block('fetch');
globalThis.WebSocket = block('WebSocket');
globalThis.EventSource = block('EventSource');
