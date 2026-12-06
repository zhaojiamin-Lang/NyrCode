import java.lang.reflect.Method;
import java.nio.file.*;
import java.util.*;

/**
 * SessionManager.listSessions 行为对比探针。
 *
 * 用法：java -cp <jar> SessionProbe.java <工作目录>
 * （单文件源码模式，Java 21 直接支持）
 *
 * 在旧版 jar 与新版 jar 上分别运行，对比输出的会话列表。
 * 验证「空会话过滤」是否改变了终端版可见的会话集合。
 */
public class SessionProbe {
    public static void main(String[] args) throws Exception {
        String workDir = args[0];
        Class<?> sm = Class.forName("com.nyrcode.session.SessionManager");
        Method list = sm.getMethod("listSessions", String.class);
        List<?> sessions = (List<?>) list.invoke(null, workDir);
        System.out.println("会话数=" + sessions.size());
        // SessionInfo 有 id/title/messageCount 等访问器
        List<String> rows = new ArrayList<>();
        for (Object s : sessions) {
            Object id = s.getClass().getMethod("id").invoke(s);
            Object title = s.getClass().getMethod("firstMessage").invoke(s);
            Object cnt = s.getClass().getMethod("messageCount").invoke(s);
            rows.add(id + " | " + cnt + " | " + title);
        }
        Collections.sort(rows);
        for (String r : rows) System.out.println("  " + r);
    }
}
