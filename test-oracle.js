// ======================================================
//  Oracle DB Wallet Test (Verbose Logging)
// ======================================================

import oracledb from "oracledb";

async function testOracleConnection() {
  try {
    console.log(" Using TNS_ADMIN =", process.env.TNS_ADMIN);

    // Optional explicit init (harmless if already set)
    oracledb.initOracleClient({
      configDir: process.env.TNS_ADMIN
    });

    console.log("  Connecting to Oracle...");
    const connection = await oracledb.getConnection({
      user: "ADMIN",
      password: "Nasim@2025AIPC",
      connectString: "aipcdb_high"
    });

    console.log(" Oracle Database Connected Successfully (Wallet Mode)!");
    const result = await connection.execute(
      "SELECT 'Oracle Connected!' AS STATUS FROM DUAL"
    );
    console.log(" Query Result:", result.rows);

    await connection.close();
    console.log(" Connection closed successfully!");
  } catch (error) {
    console.error(" Oracle Connection Error:", error);
  }
}

testOracleConnection();

