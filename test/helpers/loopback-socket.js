// Our end of a real loopback TCP connection, for the gates that ask the kernel who holds the other end
// (loopback-peer.js): a stand-in object has no peer the kernel knows, and is refused.
import net from 'node:net';

/**
 * Accept one connection dialled from this process to `dial` on a server bound to `bind`; resolves with the accepted
 * socket, which carries `done()` to close both ends and the server.
 * @param {string} [dial]
 * @param {string} [bind]
 * @returns {Promise<net.Socket & { done: () => void }>}
 */
export async function loopbackSocket(dial = '127.0.0.1', bind = dial) {
  const srv = net.createServer();
  await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(0, bind, () => resolve(undefined)); });
  const accepted = new Promise(resolve => srv.once('connection', resolve));
  const client = net.connect(/** @type {net.AddressInfo} */ (srv.address()).port, dial);
  const socket = /** @type {net.Socket & { done: () => void }} */ (await accepted);
  socket.done = () => { client.destroy(); socket.destroy(); srv.close(); };
  return socket;
}
