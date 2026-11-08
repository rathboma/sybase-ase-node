// Runs JDBC scenarios against ASE so the wire traffic of a reference driver
// (SAP jConnect, jTDS) can be recorded via tools/capture-proxy.mjs, and so
// their decoded results can serve as an oracle for ours.
// Each scenario uses its own connection, so captures are split per scenario.
//
//   java -cp <driver.jar> tools/jdbc-capture/Scenarios.java <jconnect|jtds> <host> <port> [scenario...]
//
// Fixed scenarios: see run() below. Ad-hoc scenarios (used by tools/capture-sql.sh):
//   sql   executes $SQL with Statement.execute
//   psql  executes $SQL as a PreparedStatement with parameters from $PARAMS:
//         ";;"-separated "type:value" items, where type is one of int, bigint,
//         smallint, tinyint, bool, double, real, decimal, string, nstring, date,
//         time, timestamp, bytes (hex), null (value = java.sql.Types name).
//         Example: PARAMS='int:42;;string:hi;;decimal:-1.50;;null:VARCHAR'
//   call  executes $SQL (e.g. "{? = call sp_x(?, ?)}") as a CallableStatement;
//         $PARAMS as for psql, plus "out:<TYPE>" for output parameters.
//   corpus  executes every batch on stdin (separated by lines holding only "go")
//         with Statement.execute, all on one connection, as JSON (implies JSON=1):
//         a {"case":N} line (0-based) before each batch's results, and an
//         {"error":{...}} line where an error happened. The oracle of the
//         differential tests (test/differential/).
// Env: ASE_USER/ASE_PASSWORD (sa/sybase), ASE_DATABASE (master),
//      JDBC_PROPS="K=V,K2=V2" (extra driver properties, e.g. ENCRYPT_PASSWORD=true),
//      JSON=1 prints each result set as one JSON line (columns + rows), for diffing.
//
// Requires a Java 17+ runtime (single-file source launch; uses HexFormat). The driver jar is
// never committed: jTDS comes from Maven Central, jConnect from an ASE install.

import java.sql.*;
import java.util.*;

public class Scenarios {
  static String kind, host;
  static int port;
  static final String USER = System.getenv().getOrDefault("ASE_USER", "sa");
  static final String PASS = System.getenv().getOrDefault("ASE_PASSWORD", "sybase");
  static final String DB = System.getenv().getOrDefault("ASE_DATABASE", "master");
  static boolean JSON = "1".equals(System.getenv("JSON"));

  static Connection open() throws Exception {
    Properties p = new Properties();
    p.setProperty("user", USER);
    p.setProperty("password", PASS);
    String url, cls;
    if (kind.equals("jconnect")) {
      cls = "com.sybase.jdbc4.jdbc.SybDriver";
      url = "jdbc:sybase:Tds:" + host + ":" + port + "/" + DB;
      p.setProperty("APPLICATIONNAME", "capture-jconnect");
    } else {
      cls = "net.sourceforge.jtds.jdbc.Driver";
      url = "jdbc:jtds:sybase://" + host + ":" + port + "/" + DB;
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
          if (JSON) dumpJson(rs); else dumpText(rs);
        }
      } else {
        int n = st.getUpdateCount();
        if (n == -1) break;
        System.out.println(JSON ? "{\"updateCount\":" + n + "}" : "  updateCount: " + n);
      }
      hasRs = st.getMoreResults();
    }
  }

  static void dumpText(ResultSet rs) throws SQLException {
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

  static String q(String v) {
    if (v == null) return "null";
    StringBuilder b = new StringBuilder("\"");
    for (char ch : v.toCharArray()) {
      if (ch == '"' || ch == '\\') b.append('\\').append(ch);
      // Surrogates escaped too: a lone one (half of a pair, cut) survives.
      else if (ch < 0x20 || Character.isSurrogate(ch)) b.append(String.format("\\u%04x", (int) ch));
      else b.append(ch);
    }
    return b.append('"').toString();
  }

  // One JSON line per result set. Values are strings as JDBC renders them
  // (getString), binary as lowercase hex, so the output is stable to diff.
  static void dumpJson(ResultSet rs) throws SQLException {
    ResultSetMetaData md = rs.getMetaData();
    int n = md.getColumnCount();
    StringBuilder out = new StringBuilder("{\"columns\":[");
    for (int i = 1; i <= n; i++) {
      if (i > 1) out.append(',');
      out.append("{\"name\":").append(q(md.getColumnLabel(i)))
          .append(",\"type\":").append(q(md.getColumnTypeName(i)))
          .append(",\"jdbcType\":").append(md.getColumnType(i))
          .append(",\"precision\":").append(md.getPrecision(i))
          .append(",\"scale\":").append(md.getScale(i))
          .append(",\"nullable\":").append(md.isNullable(i) == ResultSetMetaData.columnNullable)
          .append('}');
    }
    out.append("],\"rows\":[");
    boolean first = true;
    try {
      while (rs.next()) {
        StringBuilder row = new StringBuilder(first ? "[" : ",[");
        for (int i = 1; i <= n; i++) {
          if (i > 1) row.append(',');
          int t = md.getColumnType(i);
          if (t == Types.BINARY || t == Types.VARBINARY || t == Types.LONGVARBINARY || t == Types.BLOB) {
            byte[] bytes = rs.getBytes(i);
            row.append(bytes == null ? "null" : q(java.util.HexFormat.of().formatHex(bytes)));
          } else {
            row.append(q(rs.getString(i)));
          }
        }
        out.append(row).append(']');
        first = false;
      }
    } catch (SQLException e) {
      // An error part way through the rows: print the ones read before it.
      System.out.println(out.append("]}"));
      throw e;
    }
    System.out.println(out.append("]}"));
  }

  static void bind(PreparedStatement ps, String spec) throws Exception {
    if (spec == null || spec.isEmpty()) return;
    int idx = 1;
    for (String item : spec.split(";;", -1)) {
      int colon = item.indexOf(':');
      String type = item.substring(0, colon), v = item.substring(colon + 1);
      switch (type) {
        case "int": ps.setInt(idx, Integer.parseInt(v)); break;
        case "bigint": ps.setLong(idx, Long.parseLong(v)); break;
        case "smallint": ps.setShort(idx, Short.parseShort(v)); break;
        case "tinyint": ps.setByte(idx, (byte) Integer.parseInt(v)); break;
        case "bool": ps.setBoolean(idx, Boolean.parseBoolean(v)); break;
        case "double": ps.setDouble(idx, Double.parseDouble(v)); break;
        case "real": ps.setFloat(idx, Float.parseFloat(v)); break;
        case "decimal": ps.setBigDecimal(idx, new java.math.BigDecimal(v)); break;
        case "string": ps.setString(idx, v); break;
        case "nstring": ps.setNString(idx, v); break;
        case "date": ps.setDate(idx, java.sql.Date.valueOf(v)); break;
        case "time": ps.setTime(idx, Time.valueOf(v)); break;
        case "timestamp": ps.setTimestamp(idx, Timestamp.valueOf(v)); break;
        case "bytes": ps.setBytes(idx, java.util.HexFormat.of().parseHex(v)); break;
        case "null": ps.setNull(idx, Types.class.getField(v).getInt(null)); break;
        case "out": ((CallableStatement) ps).registerOutParameter(idx, Types.class.getField(v).getInt(null)); break;
        default: throw new IllegalArgumentException("unknown param type " + type);
      }
      idx++;
    }
  }

  static void exec(Connection c, String sql) throws SQLException {
    try (Statement st = c.createStatement()) {
      dump(st, st.execute(sql));
    }
  }

  // The "corpus" scenario: each batch from stdin in turn, on one connection.
  // An error prints as {"error":{...}} lines (one per SQLException of the
  // chain: the server's message number, SQLSTATE and text) where it happened, and
  // the batch's later results are read on, as far as jConnect hands them
  // over: a batch goes on past most errors.
  static void corpus(Connection c) throws Exception {
    String input = new String(System.in.readAllBytes(), java.nio.charset.StandardCharsets.UTF_8);
    // UNIX_LINES: only \n ends a line, as for the JavaScript side (not U+0085).
    String[] batches = java.util.regex.Pattern.compile("^go[ \\t]*\\r?$\\n?",
        java.util.regex.Pattern.MULTILINE | java.util.regex.Pattern.UNIX_LINES).split(input, -1);
    int n = batches[batches.length - 1].isBlank() ? batches.length - 1 : batches.length;
    for (int i = 0; i < n; i++) {
      System.out.println("{\"case\":" + i + "}");
      try (Statement st = c.createStatement()) {
        // The SQL as written, without JDBC escapes ({fn ...}, {d ...}) rewritten.
        st.setEscapeProcessing(false);
        boolean started = false;
        // Bounded, should a driver repeat an error rather than move past it.
        for (int errors = 0; errors < 100; ) {
          try {
            boolean hasRs = started ? st.getMoreResults() : st.execute(batches[i]);
            started = true;
            if (hasRs) {
              try (ResultSet rs = st.getResultSet()) {
                dumpJson(rs);
              }
            } else {
              int count = st.getUpdateCount();
              if (count == -1) break;
              System.out.println("{\"updateCount\":" + count + "}");
            }
          } catch (SQLException e) {
            started = true;
            errors++;
            for (SQLException x = e; x != null; x = x.getNextException()) {
              System.out.println("{\"error\":{\"code\":" + x.getErrorCode() + ",\"sqlState\":" + q(x.getSQLState())
                  + ",\"message\":" + q(x.getMessage() == null ? null : x.getMessage().trim()) + "}}");
            }
          }
        }
      }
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
    if (!JSON) System.out.println("== " + name);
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
        case "sql":
          exec(c, System.getenv("SQL"));
          break;
        case "psql":
          try (PreparedStatement ps = c.prepareStatement(System.getenv("SQL"))) {
            bind(ps, System.getenv("PARAMS"));
            dump(ps, ps.execute());
          }
          break;
        case "call":
          try (CallableStatement cs = c.prepareCall(System.getenv("SQL"))) {
            String spec = System.getenv("PARAMS");
            bind(cs, spec);
            dump(cs, cs.execute());
            if (spec != null && !spec.isEmpty()) {
              String[] items = spec.split(";;", -1);
              for (int i = 0; i < items.length; i++)
                if (items[i].startsWith("out:")) System.out.println("  out " + (i + 1) + ": " + cs.getString(i + 1));
            }
          }
          break;
        case "corpus":
          corpus(c);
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
    // UTF-8 whatever the locale, so no character becomes '?' on the way out.
    System.setOut(new java.io.PrintStream(new java.io.FileOutputStream(java.io.FileDescriptor.out), true,
        java.nio.charset.StandardCharsets.UTF_8));
    kind = args[0];
    host = args[1];
    port = Integer.parseInt(args[2]);
    List<String> names = args.length > 3
        ? Arrays.asList(args).subList(3, args.length)
        : List.of("select1", "alltypes", "multi", "error", "prepared", "dml", "proc", "tx", "cancel", "lob", "meta");
    if (names.contains("corpus")) JSON = true;
    for (String n : names) {
      try {
        run(n);
      } catch (SQLException e) {
        System.out.println("  SQLException: " + e.getErrorCode() + " " + e.getSQLState() + " " + e.getMessage().trim());
      } catch (Exception e) {
        System.out.println("  FAILED: " + e);
      }
    }
  }
}
