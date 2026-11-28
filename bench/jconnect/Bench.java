// Times SAP jConnect reading the benchmark query, for docs/benchmarks.md:
// the same query as bench/run.ts's live cases, on the same machine, each
// value fetched with getObject() so jConnect converts every one as our
// driver does. bench/run.ts runs it; by hand:
//
//   java -cp .cache/jars/jconn4.jar bench/jconnect/Bench.java <host> <port> <warmups> <runs> "<sql>"
//
// Env: ASE_USER, ASE_PASSWORD, ASE_DATABASE; JDBC_PROPS="K=V,K2=V2" for
// extra connection properties (PACKETSIZE=4096, say). Prints one JSON line:
// the packet size jConnect asked for, then each timed run's rows and ms.
// Needs Java 17+ (single-file source launch). The jar is never committed.

import java.sql.*;
import java.util.*;

public class Bench {
  public static void main(String[] args) throws Exception {
    String host = args[0];
    int port = Integer.parseInt(args[1]);
    int warmups = Integer.parseInt(args[2]);
    int runs = Integer.parseInt(args[3]);
    String sql = args[4];
    Map<String, String> env = System.getenv();
    Properties p = new Properties();
    p.setProperty("user", env.getOrDefault("ASE_USER", "ase_test"));
    p.setProperty("password", env.getOrDefault("ASE_PASSWORD", "ase_test_pw1"));
    p.setProperty("APPLICATIONNAME", "bench-jconnect");
    for (String kv : env.getOrDefault("JDBC_PROPS", "").split(",")) {
      int eq = kv.indexOf('=');
      if (eq > 0) p.setProperty(kv.substring(0, eq), kv.substring(eq + 1));
    }
    String url = "jdbc:sybase:Tds:" + host + ":" + port + "/" + env.getOrDefault("ASE_DATABASE", "ase_node_test");
    // DriverManager can't see a driver loaded by the source launcher's class loader.
    Driver driver = (Driver) Class.forName("com.sybase.jdbc4.jdbc.SybDriver").getDeclaredConstructor().newInstance();
    StringBuilder out = new StringBuilder();
    try (Connection conn = driver.connect(url, p)) {
      out.append("{\"packetSize\":\"").append(p.getProperty("PACKETSIZE", "default")).append("\",\"runs\":[");
      for (int i = 0; i < warmups + runs; i++) {
        long start = System.nanoTime();
        long rows = 0;
        long checksum = 0;
        try (Statement st = conn.createStatement(); ResultSet rs = st.executeQuery(sql)) {
          int columns = rs.getMetaData().getColumnCount();
          while (rs.next()) {
            for (int c = 1; c <= columns; c++) {
              Object value = rs.getObject(c);
              if (value != null) checksum += value.hashCode();
            }
            rows++;
          }
        }
        double ms = (System.nanoTime() - start) / 1e6;
        if (i < warmups) continue;
        if (i > warmups) out.append(',');
        out.append("{\"rows\":").append(rows).append(",\"ms\":").append(ms).append(",\"checksum\":").append(checksum).append('}');
      }
    }
    System.out.println(out.append("]}"));
  }
}
