// Module worker for converting an Impulse Tracker module to a song
// (new Worker(url, { type: 'module' })); the protocol and the page side are in
// player/module-edit.js. One worker per conversion: the page terminates it after the reply.
import { handleConvertMessage } from './module-edit.js';

self.onmessage = ({ data }) => {
  const reply = handleConvertMessage(data);
  try {
    self.postMessage(reply);
  } catch (e) { // a reply that cannot be cloned still answers its request
    self.postMessage({ id: data?.id, ok: false, errors: [`the converted song could not be sent back: ${e?.message ?? e}`] });
  }
};
