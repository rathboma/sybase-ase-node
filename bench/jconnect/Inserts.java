// Times SAP jConnect inserting the insert benchmark's rows with
// PreparedStatement.addBatch() and executeBatch(), for docs/benchmarks.md
// "Inserts": the same table and values as bench/inserts.ts, which runs it.
// By hand:
//
//   java -cp .cache/jars/jconn4.jar bench/jconnect/Inserts.java <host> <port> <table> <rows> <warmups> <runs>
//
// Env: ASE_USER, ASE_PASSWORD, ASE_DATABASE. The table must exist; it is
// truncated before each run. Prints one JSON line: each timed run's ms.
// Needs Java 17+ (single-file source launch). The jar is never committed.

import java.sql.*;
import java.time.*;
import java.util.*;

public class Inserts {
  public static void main(String[] args) throws Exception {
    String host = args[0];
    int port = Integer.parseInt(args[1]);
    String table = args[2];
    int rows = Integer.parseInt(args[3]);
    int warmups = Integer.parseInt(args[4]);
    int runs = Integer.parseInt(args[5]);
    Map<String, String> env = System.getenv();
    Properties p = new Properties();
    p.setProperty("user", env.getOrDefault("ASE_USER", "ase_test"));
    p.setProperty("password", env.getOrDefault("ASE_PASSWORD", "ase_test_pw1"));
    p.setProperty("APPLICATIONNAME", "bench-jconnect");
    String url = "jdbc:sybase:Tds:" + host + ":" + port + "/" + env.getOrDefault("ASE_DATABASE", "ase_node_test");
    // DriverManager can't see a driver loaded by the source launcher's class loader.
    Driver driver = (Driver) Class.forName("com.sybase.jdbc4.jdbc.SybDriver").getDeclaredConstructor().newInstance();
    StringBuilder out = new StringBuilder("{\"ms\":[");
    try (Connection conn = driver.connect(url, p)) {
      String insert = "insert " + table + " (id, label, created, amount) values (?, ?, ?, ?)";
      for (int run = 0; run < warmups + runs; run++) {
        try (Statement st = conn.createStatement()) {
          st.execute("truncate table " + table);
        }
        long start = System.nanoTime();
        try (PreparedStatement ps = conn.prepareStatement(insert)) {
          for (int i = 0; i < rows; i++) {
            // The values bench/inserts.ts sends.
            StringBuilder label = new StringBuilder("label " + i);
            while (label.length() < 5 + (i % 27)) label.append('*');
            LocalDateTime created = LocalDateTime.of(2026, 1, 1, i % 24, i % 60, i % 60, (i % 1000) * 1_000_000)
                .plusDays(i % 365);
            ps.setInt(1, i);
            ps.setString(2, label.toString());
            ps.setTimestamp(3, Timestamp.valueOf(created));
            ps.setDouble(4, ((i * 37) % 100000) + (i % 100) / 100.0);
            ps.addBatch();
          }
          ps.executeBatch();
        }
        double ms = (System.nanoTime() - start) / 1e6;
        if (run >= warmups) out.append(run > warmups ? "," : "").append(ms);
      }
    }
    System.out.println(out.append("]}"));
  }
}
