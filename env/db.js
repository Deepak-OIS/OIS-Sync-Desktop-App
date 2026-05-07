
const sql = require('mssql');

const config = {
  user: 'sa',
  password: 'welcome@123',
  server: '192.168.1.145',
  database: 'OISVAULT_QA',
  connectionTimeout: 30000,
  requestTimeout: 120000,
  options: {
    encrypt: false,
    trustServerCertificate: true
  },
  pool: {
    max: 10,
    min: 0,
    idleTimeoutMillis: 30000
  }
};

const poolPromise = new sql.ConnectionPool(config)
  .connect()
  .then(pool => {
    console.log('Connected to MSSQL');
    return pool;
  })
  .catch(err => console.log('DB Connection Failed', err));

module.exports = {
  sql,
  poolPromise
};
