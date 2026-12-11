const { rename } = require('node:fs');

// Bunyan rotates log files to generation names in the same directory.
module.exports = rename;
