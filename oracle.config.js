// ======================================================
//  Oracle Autonomous DB (Wallet + TLS Mode)
//  Author: Nasim Bhay
//  Version: 2025.10  Final Enterprise Build
// ======================================================

import oracledb from "oracledb";
import dotenv from "dotenv";

dotenv.config();

// ======================================================
//  Initialize Oracle Wallet / Instant Client
// ======================================================
try {
  if (oracledb.initOracleClient) {
    const walletPath =
      process.env.ORACLE_WALLET_LOCATION ||
      "/home/ubuntu/aipc-backend/oracle_wallet/Wallet_AIPCDB";

    oracledb.initOracleClient({ configDir: walletPath });
    console.log(" Oracle Wallet Initialized:", walletPath);
  }
} catch (err) {
  console.log(" Oracle Instant Client init skipped:", err.message);
}

// ======================================================
//  Oracle Global Settings
// ======================================================
oracledb.outFormat = oracledb.OUT_FORMAT_OBJECT;
oracledb.autoCommit = true;
oracledb.stmtCacheSize = 40;

// ======================================================
//  Create Oracle Connection (Reusable)
// ======================================================
export async function getOracleConnection() {
  try {
    const connection = await oracledb.getConnection({
      user: process.env.ORACLE_USER,
      password: process.env.ORACLE_PASSWORD,
      connectString: process.env.ORACLE_CONNECT_STRING,
    });

    console.log(" Oracle Connected Successfully (Wallet TLS Mode)");
    return connection;
  } catch (err) {
    console.error(" Oracle Connection Error:", err.message);
    throw err;
  }
}

// ======================================================
//  Safe Oracle Query Helper (Auto-handle connect/close)
// ======================================================
export async function safeOracleQuery(sql, binds = [], options = {}) {
  let connection;
  try {
    connection = await getOracleConnection();
    const result = await connection.execute(sql, binds, options);
    return result.rows || result.outBinds || result;
  } catch (err) {
    // Common transient network errors (ECONNRESET, NJS-500/501)
    if (
      err.message.includes("NJS-500") ||
      err.message.includes("NJS-501") ||
      err.message.includes("ECONNRESET")
    ) {
      console.warn(" Oracle transient error, retrying once...");
      try {
        connection = await getOracleConnection();
        const retry = await connection.execute(sql, binds, options);
        return retry.rows || retry.outBinds || retry;
      } catch (retryErr) {
        console.error(" Oracle Retry Failed:", retryErr.message);
        throw retryErr;
      }
    } else {
      console.error(" Oracle Query Error:", err.message);
      throw err;
    }
  } finally {
    if (connection) {
      try {
        await connection.close();
        console.log(" Oracle Connection Closed");
      } catch (closeErr) {
        console.error(" Error closing Oracle connection:", closeErr.message);
      }
    }
  }
}

// ======================================================
//  Test Oracle Connection Function
// ======================================================
export async function testOracle() {
  try {
    const rows = await safeOracleQuery(
      "SELECT 'Oracle Connected Successfully (Wallet TLS Mode)' AS STATUS FROM DUAL"
    );
    console.log(" Query Result:", rows);
    return rows[0]?.STATUS || "OK";
  } catch (err) {
    console.error(" Oracle Connection Test Failed:", err.message);
    throw err;
  }
}

