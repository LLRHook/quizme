// Separate entry for the 1.1 worker protocol. Unpacked upgrades can otherwise
// resume 1.0's cached worker alongside new popup files after a browser restart.
import './background.js';
