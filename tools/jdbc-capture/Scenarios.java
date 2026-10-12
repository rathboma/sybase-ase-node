// Runs a fixed set of JDBC scenarios against ASE so the wire traffic of a
// reference driver (SAP jConnect, jTDS) can be recorded via tools/capture-proxy.mjs.
// Each scenario uses its own connection, so captures are split per scenario.
//
//   java -cp <driver.jar> tools/jdbc-capture/Scenarios.java <jconnect|jtds> <host> <port> [scenario...]
//
// Requires a Java 11+ runtime (single-file source launch). The driver jar is
// never committed: jTDS comes from Maven Central, jConnect from an ASE install.

import java.sql.*;
import java.util.*;

public class Scenarios {
  static String kind, host;
  static int port;
  static final String USER = System.getenv().getOrDefault("ASE_USER", "sa");
  static final String PASS = System.getenv().getOrDefault("ASE_PASSWORD", "sybase");

  static Connection open() throws Exception {
    Properties p = new Properties();
    p.setProperty("user", USER);
    p.setProperty("password", PASS);
    String url, cls;
    if (kind.equals("jconnect")) {
      cls = "com.sybase.jdbc4.jdbc.SybDriver";
      url = "jdbc:sybase:Tds:" + host + ":" + port + "/master";
      p.setProperty("APPLICATIONNAME", "capture-jconnect");
    } else {
      cls = "net.sourceforge.jtds.jdbc.Driver";
      url = "jdbc:jtds:sybase://" + host + ":" + port + "/master";
      p.setProperty("appName", "capture-jtds");
    }
    // Extra driver properties (e.g. ENCRYPT_PASSWORD=true, DYNAMIC_PREPARE=true)
    // can be passed as JDBC_PROPS="K=V,K2=V2".
    for (String kv : System.getenv().getOrDefault("JDBC_PROPS", "").split(",")) {
      if (kv.contains("=")) p.setProperty(kv.substring(0, kv.indexOf('=')), kv.substring(kv.indexOf('=') + 1));
    }
    // Instantiate directly: DriverManager can't see drivers loaded by the
    // single-file source launcher's class loader.
    Driver d = (Driver) Class.forName(cls).getDeclaredConstructor().newInstance();
    return d.connect(url, p);
  }

  static void dump(Statement st, boolean hasRs) throws SQLException {
    while (true) {
      if (hasRs) {
        try (ResultSet rs = st.getResultSet()) {
          ResultSetMetaData md = rs.getMetaData();
          StringBuilder h = new StringBuilder("  cols:");
          for (int i = 1; i <= md.getColumnCount(); i++)
            h.append(' ').append(md.getColumnLabel(i)).append(':').append(md.getColumnTypeName(i));
          System.out.println(h);
          while (rs.next()) {
            StringBuilder r = new StringBuilder("  row:");
            for (int i = 1; i <= md.getColumnCount(); i++) {
              String v = rs.getString(i);
              if (v != null && v.length() > 60) v = v.substring(0, 60) + "...(" + v.length() + " chars)";
              r.append(" | ").append(v);
            }
            System.out.println(r);
          }
        }
      } else {
        int n = st.getUpdateCount();
        if (n == -1) break;
        System.out.println("  updateCount: " + n);
      }
      hasRs = st.getMoreResults();
    }
  }

  static void exec(Connection c, String sql) throws SQLException {
    try (Statement st = c.createStatement()) {
      dump(st, st.execute(sql));
    }
  }

  static final String ALL_TYPES_SQL =
      "select convert(tinyint, 255) as ti, convert(smallint, -32768) as si, convert(int, 2147483647) as i,"
          + " convert(bigint, -9223372036854775808) as bi, convert(unsigned int, 4294967295) as ui,"
          + " convert(unsigned bigint, 18446744073709551615) as ubi,"
          + " convert(real, 1.5) as r, convert(float, -2.25e100) as f,"
          + " convert(numeric(38,10), -1234567890123456789012345678.0123456789) as n,"
          + " convert(decimal(5,2), 123.45) as dec,"
          + " convert(money, -922337203685477.5807) as m, convert(smallmoney, 214748.3647) as sm,"
          + " convert(datetime, '2026-01-02 03:04:05.123') as dt, convert(smalldatetime, '2026-01-02 03:04') as sdt,"
          + " convert(date, '2026-01-02') as d, convert(time, '03:04:05.123') as t,"
          + " convert(bigdatetime, '2026-01-02 03:04:05.123456') as bdt, convert(bigtime, '03:04:05.123456') as bt,"
          + " convert(bit, 1) as b, convert(char(5), 'ab') as c, convert(varchar(10), 'xyz') as vc,"
          + " convert(unichar(3), 'u') as uc, convert(univarchar(10), 'uni') as uvc,"
          + " convert(binary(4), 0x01020304) as bin, convert(varbinary(8), 0xdeadbeef) as vbin,"
          + " convert(int, null) as nulli, convert(varchar(10), null) as nullvc";

  static void run(String name) throws Exception {
    System.out.println("== " + name);
    try (Connection c = open()) {
      switch (name) {
        case "select1":
          exec(c, "select 1 as one, 'abc' as s, getdate() as d");
          break;
        case "alltypes":
          exec(c, ALL_TYPES_SQL);
          break;
        case "multi":
          exec(c, "select 1 as a select 'two' as b, 3 as c print 'hello from print' select name from sysdatabases where dbid < 3");
          break;
        case "error":
          try {
            exec(c, "select * from no_such_table");
          } catch (SQLException e) {
            System.out.println("  error: " + e.getErrorCode() + " " + e.getSQLState() + " " + e.getMessage());
          }
          break;
        case "prepared":
          try (PreparedStatement ps = c.prepareStatement(
              "select ? as i, ? as s, ? as d, ? as n, ? as nul")) {
            ps.setInt(1, 42);
            ps.setString(2, "hello");
            ps.setTimestamp(3, Timestamp.valueOf("2026-01-02 03:04:05.123"));
            ps.setBigDecimal(4, new java.math.BigDecimal("-12345.6789"));
            ps.setNull(5, Types.VARCHAR);
            dump(ps, ps.execute());
            ps.setInt(1, 43);
            dump(ps, ps.execute());
          }
          break;
        case "dml":
          exec(c, "create table #t (id int primary key, v varchar(20) null)");
          try (PreparedStatement ps = c.prepareStatement("insert into #t values (?, ?)")) {
            for (int i = 0; i < 3; i++) {
              ps.setInt(1, i);
              ps.setString(2, "v" + i);
              System.out.println("  inserted: " + ps.executeUpdate());
            }
          }
          exec(c, "update #t set v = 'x' where id > 0");
          exec(c, "select * from #t order by id");
          break;
        case "proc":
          // ASE cannot create '#' procedures, so use a scratch proc in tempdb.
          exec(c, "use tempdb");
          exec(c, "if object_id('capture_p') is not null drop procedure capture_p");
          exec(c, "create procedure capture_p @a int, @b varchar(20) output as begin select @b = 'out' + convert(varchar, @a) select @a as echo return 7 end");
          try (CallableStatement cs = c.prepareCall("{? = call capture_p(?, ?)}")) {
            cs.registerOutParameter(1, Types.INTEGER);
            cs.setInt(2, 5);
            cs.registerOutParameter(3, Types.VARCHAR);
            dump(cs, cs.execute());
            System.out.println("  return: " + cs.getInt(1) + " out: " + cs.getString(3));
          }
          break;
        case "tx":
          c.setAutoCommit(false);
          exec(c, "select @@trancount as tc, @@tranchained as chained");
          c.rollback();
          c.setAutoCommit(true);
          break;
        case "cancel":
          try (Statement st = c.createStatement()) {
            new Thread(() -> {
              try { Thread.sleep(500); st.cancel(); } catch (Exception e) { e.printStackTrace(); }
            }).start();
            try {
              st.execute("waitfor delay '00:00:05' select 1");
            } catch (SQLException e) {
              System.out.println("  cancelled: " + e.getMessage());
            }
          }
          exec(c, "select 'after cancel' as s");
          break;
        case "lob":
          exec(c, "create table #lob (id int, t text null, i image null, u unitext null)");
          try (PreparedStatement ps = c.prepareStatement("insert into #lob values (1, ?, ?, ?)")) {
            ps.setString(1, "x".repeat(5000));
            ps.setBytes(2, new byte[3000]);
            ps.setString(3, "unitext é中");
            ps.executeUpdate();
          }
          exec(c, "select id, datalength(t) as tl, t, i, u from #lob");
          break;
        case "meta":
          DatabaseMetaData md = c.getMetaData();
          System.out.println("  product: " + md.getDatabaseProductVersion());
          try (ResultSet rs = md.getTables(null, "dbo", "sysobjects", null)) {
            while (rs.next()) System.out.println("  table: " + rs.getString("TABLE_NAME"));
          }
          break;
        default:
          throw new IllegalArgumentException("unknown scenario " + name);
      }
    }
  }

  public static void main(String[] args) throws Exception {
    kind = args[0];
    host = args[1];
    port = Integer.parseInt(args[2]);
    List<String> names = args.length > 3
        ? Arrays.asList(args).subList(3, args.length)
        : List.of("select1", "alltypes", "multi", "error", "prepared", "dml", "proc", "tx", "cancel", "lob", "meta");
    for (String n : names) {
      try {
        run(n);
      } catch (Exception e) {
        System.out.println("  FAILED: " + e);
      }
    }
  }
}
