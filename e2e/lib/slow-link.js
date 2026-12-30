'use strict';
// A slow, lossy line between a Server and a Client on one machine (Linux, and sudo
// without a password): the Client is put into a network namespace of its own, and
// the only way out of it is a pair of virtual interfaces that `tc netem` holds up.
// No real interface of the machine is touched.
const { spawnSync } = require('node:child_process');

// A network of two addresses, in a range nobody is likely to use.
const HOST = '10.200.77.1';
const CLIENT = '10.200.77.2';

function sudo(...args) {
  const res = spawnSync('sudo', ['-n', ...args], { encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`sudo ${args.join(' ')}: ${res.stderr || res.error}`);
  return res.stdout;
}

/**
 * Make the line, as fast as the machine is until `shape` is called.
 * `prefix` is what to start a program through for it to be at the Client's end, as
 * this account and with the environment given.
 */
function createSlowLink() {
  const name = `strd${process.pid}`;
  const ends = [`${name}h`.slice(-15), `${name}c`.slice(-15)];
  const inside = ['nsenter', `--net=/run/netns/${name}`];
  const stop = () => {
    // The pair goes with the namespace that has one end of it.
    spawnSync('sudo', ['-n', 'ip', 'netns', 'del', name]);
    spawnSync('sudo', ['-n', 'ip', 'link', 'del', ends[0]]);
  };
  try {
    sudo('ip', 'netns', 'add', name);
    sudo('ip', 'link', 'add', ends[0], 'type', 'veth', 'peer', 'name', ends[1], 'netns', name);
    sudo('ip', 'addr', 'add', `${HOST}/30`, 'dev', ends[0]);
    sudo('ip', 'link', 'set', ends[0], 'up');
    sudo(...inside, 'ip', 'addr', 'add', `${CLIENT}/30`, 'dev', ends[1]);
    sudo(...inside, 'ip', 'link', 'set', ends[1], 'up');
    sudo(...inside, 'ip', 'link', 'set', 'lo', 'up');
  } catch (err) {
    stop();
    throw err;
  }
  const qdisc = (...args) => {
    sudo('tc', 'qdisc', ...args.slice(0, 1), 'dev', ends[0], 'root', ...args.slice(1));
    sudo(...inside, 'tc', 'qdisc', ...args.slice(0, 1), 'dev', ends[1], 'root', ...args.slice(1));
  };
  return {
    host: HOST,
    client: CLIENT,
    prefix: (env) => [
      'sudo',
      '-n',
      `--preserve-env=${Object.keys(env).join(',')}`,
      ...inside,
      'setpriv',
      `--reuid=${process.getuid()}`,
      `--regid=${process.getgid()}`,
      '--init-groups',
      'env',
      // sudo sets its own, whatever it is told to keep.
      `PATH=${env.PATH}`,
    ],
    /**
     * Both ways the same: `delay` ms on the way, `loss` percent lost, `kbit` a second.
     * The queue in front of it holds about a second, as a home router's does: with
     * netem's own 1000 packets nothing would ever be lost to a full one, and what
     * is measured would be how long that queue is.
     */
    shape({ delay, loss, kbit }) {
      const packets = Math.max(20, Math.ceil((kbit * 1000) / 8 / 1500));
      const line = ['delay', `${delay}ms`, 'loss', `${loss}%`, 'rate', `${kbit}kbit`];
      qdisc('replace', 'netem', 'limit', String(packets), ...line);
    },
    clear: () => qdisc('del'),
    /** Pull the cable out, or put it back. */
    cut: (is) => sudo('ip', 'link', 'set', ends[0], is ? 'down' : 'up'),
    stop,
  };
}

module.exports = { createSlowLink };
