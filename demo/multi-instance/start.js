/**
 * Start script for the multi-instance terminal demo.
 *
 * Usage:
 *   node demo/multi-instance/start.js [--instances N] [--port P]
 */

// @ts-check

const startMultiInstanceServer = require('../dist/multi-instance-server-bundle.js').default;

startMultiInstanceServer();
