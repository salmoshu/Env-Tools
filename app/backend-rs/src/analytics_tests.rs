//! 原生分析引擎测试：与原 Python 实现的 AnalyticsTests
//! 口径一一对应（时间戳规整、Codex 增量拆分、agent 归因、聚合、增量扫描）。

use std::path::Path;

use chrono::TimeZone;

use crate::analytics::{cli_of, AnalyticsState, Source};

fn kimi_line(
    ts: i64,
    model: &str,
    input: i64,
    output: i64,
    cache_read: i64,
    cache_creation: i64,
) -> String {
    format!(
        r#"{{"type":"usage.record","usageScope":"turn","time":{ts},"model":"{model}","usage":{{"inputOther":{input},"output":{output},"inputCacheRead":{cache_read},"inputCacheCreation":{cache_creation}}}}}"#
    )
}

/// OMP 行时间戳是 UTC ISO 8601。测试里按"相对 now 的秒数"生成，避免
/// 在 CI（UTC）或非 UTC+8 机器上落进不同的时间窗 / 本地日期桶。
fn omp_iso(now: chrono::DateTime<chrono::Local>, secs_ago: i64, millis: u32) -> String {
    chrono::DateTime::<chrono::Utc>::from_timestamp(now.timestamp() - secs_ago, millis * 1_000_000)
        .expect("valid timestamp")
        .format("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string()
}

/// OMP 会话文件名里的时间戳（`2026-11-16T04-00-00-000Z` 形态）。
fn omp_stamp(now: chrono::DateTime<chrono::Local>, secs_ago: i64) -> String {
    chrono::DateTime::<chrono::Utc>::from_timestamp(now.timestamp() - secs_ago, 0)
        .expect("valid timestamp")
        .format("%Y-%m-%dT%H-%M-%S-000Z")
        .to_string()
}

fn codex_token_line(
    input_tokens: i64,
    cached: i64,
    cache_write: i64,
    output: i64,
    iso: &str,
) -> String {
    format!(
        r#"{{"timestamp":"{iso}","type":"event_msg","payload":{{"type":"token_count","info":{{"total_token_usage":{{"input_tokens":{input_tokens},"cached_input_tokens":{cached},"cache_write_input_tokens":{cache_write},"output_tokens":{output}}},"last_token_usage":{{"input_tokens":{input_tokens},"cached_input_tokens":{cached},"cache_write_input_tokens":{cache_write},"output_tokens":{output}}}}}}}}}"#
    )
}

#[test]
fn supported_agents_are_clients() {
    let sources = [
        (Source::Kimi, "kimi"), (Source::Codex, "codex"), (Source::KimiWork, "kimi-work"),
        (Source::Omp, "omp"), (Source::ZCode, "zcode"), (Source::Dsh, "dsh"), (Source::Pi, "pi"),
    ];
    for (source, name) in sources {
        assert_eq!(cli_of(source), name);
        assert!(crate::analytics::AGENTS.contains(&name));
    }
    assert_eq!(crate::analytics::AGENTS.len(), sources.len() + 1);
}

#[test]
fn codex_timestamp_handles_iso_z() {
    let line = codex_token_line(1000, 600, 10, 200, "2026-09-16T08:00:00.000Z");
    let expected = chrono::Utc
        .with_ymd_and_hms(2026, 9, 16, 8, 0, 0)
        .unwrap()
        .timestamp();
    let record = crate::analytics::parse_codex_token_line(&line, "gpt-5.6-sol", "codex-x")
        .expect("token line should parse");
    // 非缓存输入 = input_tokens - cached_input_tokens
    assert_eq!(record.ts, expected);
    assert_eq!(record.input, 400);
    assert_eq!(record.output, 200);
    assert_eq!(record.cache_read, 600);
    assert_eq!(record.cache_creation, 10);
}

#[test]
fn codex_cumulative_only_line_is_skipped() {
    let old_line = r#"{"timestamp":"2026-09-16T08:00:00.000Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":9}}}}"#;
    assert!(crate::analytics::parse_codex_token_line(old_line, "", "s").is_none());
}

#[test]
fn codex_meta_cwd_accepts_both_layouts() {
    // 旧版 CLI / Zed：顶层 type，cwd 直接在 payload（无 payload.type）
    let legacy = r#"{"timestamp":"2026-09-24T08:05:57.850Z","type":"session_meta","payload":{"session_id":"01a07c1f","id":"01a0d273","cwd":"/home/winchell/E-Wagon","originator":"zed"}}"#;
    assert_eq!(
        crate::analytics::parse_codex_meta_cwd(legacy).as_deref(),
        Some("/home/winchell/E-Wagon")
    );
    // 新版 CLI：payload.type == "session_meta"
    let wrapped = r#"{"timestamp":"2026-09-24T08:05:57.850Z","type":"event_msg","payload":{"type":"session_meta","cwd":"D:\\projects\\Env-Tools"}}"#;
    assert_eq!(
        crate::analytics::parse_codex_meta_cwd(wrapped).as_deref(),
        Some("D:\\projects\\Env-Tools")
    );
    // 非 session_meta 行 / 空 cwd 一律拒绝
    let other = r#"{"timestamp":"2026-09-24T08:05:57.850Z","type":"event_msg","payload":{"type":"token_count"}}"#;
    assert!(crate::analytics::parse_codex_meta_cwd(other).is_none());
    let empty_cwd = r#"{"type":"session_meta","payload":{"cwd":""}}"#;
    assert!(crate::analytics::parse_codex_meta_cwd(empty_cwd).is_none());
}

/// codex rollout 行构造器：顶层 type + payload，毫秒级时间戳
fn cx_line(iso: &str, top: &str, payload: &str) -> String {
    format!(r#"{{"timestamp":"{iso}","type":"{top}","payload":{payload}}}"#)
}

fn cx_usage(iso: &str, output: i64) -> String {
    cx_line(
        iso,
        "token_usage_record",
        &format!(r#"{{"usage":{{"input_tokens":10,"output_tokens":{output}}}}}"#),
    )
}

fn cx_token_count(iso: &str, output: i64) -> String {
    cx_line(
        iso,
        "event_msg",
        &format!(
            r#"{{"type":"token_count","info":{{"last_token_usage":{{"input_tokens":10,"cached_input_tokens":0,"output_tokens":{output}}},"total_token_usage":{{"input_tokens":10,"output_tokens":{output}}}}}}}"#
        ),
    )
}

#[test]
fn codex_tpot_pairs_usage_record_with_token_count() {
    let dir = tempfile_dir();
    let home = dir.join("home");
    let rollout = home
        .join(".codex")
        .join("sessions")
        .join("2026")
        .join("09")
        .join("26")
        .join("rollout-2026-09-26T08-00-00-01a0test-0000-0000-00000000cafe.jsonl");
    let lines = vec![
        cx_line("2026-09-26T08:00:00.000Z", "session_meta", r#"{"cwd":"/home/u/proj"}"#),
        cx_line("2026-09-26T08:00:00.100Z", "event_msg", r#"{"type":"task_started"}"#),
        cx_line("2026-09-26T08:00:00.200Z", "response_item", r#"{"type":"message","role":"user"}"#),
        cx_line("2026-09-26T08:00:02.000Z", "response_item", r#"{"type":"reasoning"}"#),
        // R1：用户消息 00.200 → 响应完成 04.000，生成 3.8s
        cx_usage("2026-09-26T08:00:04.000Z", 100),
        cx_line("2026-09-26T08:00:06.000Z", "response_item", r#"{"type":"custom_tool_call_output"}"#),
        cx_token_count("2026-09-26T08:00:06.100Z", 100),
        // R2：工具产出 06.000 是新起点（而非 R1 完成时刻），生成 1.5s
        cx_line("2026-09-26T08:00:07.000Z", "response_item", r#"{"type":"reasoning"}"#),
        cx_usage("2026-09-26T08:00:07.500Z", 50),
        cx_token_count("2026-09-26T08:00:07.600Z", 50),
        // R3：间隔 10 分钟的空闲由用户消息边界截断，只计 2.0s
        cx_line("2026-09-26T08:10:00.000Z", "response_item", r#"{"type":"message","role":"user"}"#),
        cx_usage("2026-09-26T08:10:02.000Z", 10),
        cx_token_count("2026-09-26T08:10:02.100Z", 10),
        // R4：span 超过 1h 上限（边界 10:00:03 → 完成 12:00:03），丢弃
        cx_line("2026-09-26T08:10:03.000Z", "response_item", r#"{"type":"function_call_output"}"#),
        cx_usage("2026-09-26T12:00:03.000Z", 5),
        cx_token_count("2026-09-26T12:00:03.100Z", 5),
    ];
    write_file(&rollout, &lines);

    let mut state = AnalyticsState::default();
    assert!(state.scan(&[], &[home.join(".codex")], &[], 1_790_900_000));
    let records: Vec<_> = state
        .files
        .values()
        .flat_map(|f| f.records.iter())
        .collect();
    assert_eq!(records.len(), 4, "四条 token_count 记录");
    let assert_close = |got: f64, want: f64| {
        assert!((got - want).abs() < 0.01, "gen_seconds {got} != {want}");
    };
    assert_close(records[0].gen_seconds, 3.8);
    assert_close(records[1].gen_seconds, 1.5);
    assert_close(records[2].gen_seconds, 2.0);
    assert_close(records[3].gen_seconds, 0.0);

    // Untimed R4 must not contribute output to the timed rate's numerator.
    let now = chrono::Local
        .with_ymd_and_hms(2026, 9, 26, 20, 0, 0)
        .unwrap();
    let all = state.aggregate(7, "all", now);
    let sessions = all["sessions"].as_array().unwrap();
    assert_eq!(sessions.len(), 1);
    let gen_rate = sessions[0]["gen_rate"].as_f64().unwrap();
    assert!(
        (gen_rate - 160.0 / 7.3).abs() < 0.05,
        "gen_rate {gen_rate} != {}",
        160.0 / 7.3
    );
    // 会话寿命吞吐（旧口径）仍可用：分母是首末记录差
    assert!(sessions[0]["rate"].as_f64().unwrap() < 1.0);
}

#[test]
fn live_codex_rate_uses_the_new_completed_request_before_token_count_arrives() {
    use std::io::Write;
    let dir = tempfile_dir();
    let home = dir.join(".codex");
    let rollout = home.join("sessions").join("rollout-fixture.jsonl");
    let now = chrono::Local::now();
    let iso = |back| omp_iso(now, back, 0);
    write_file(&rollout, &[
        cx_line(&iso(40), "session_meta", r#"{"cwd":"/home/u/project"}"#),
        cx_line(&iso(40), "turn_context", r#"{"model":"gpt-test"}"#),
        cx_line(&iso(39), "event_msg", r#"{"type":"task_started"}"#),
        cx_usage(&iso(29), 300),
        cx_token_count(&iso(28), 300),
    ]);
    let mut state = AnalyticsState::default();
    let scan = |state: &mut AnalyticsState| {
        state.scan_live(&[], std::slice::from_ref(&home), &[], &[], &[], now.timestamp());
        state.aggregate(2, "codex", now)["kpi"]["rate"]["latest_sessions"][0].clone()
    };
    assert_eq!(scan(&mut state)["latest_gen_rate"], 30.0);
    let append = |line: &str| {
        let mut file = std::fs::OpenOptions::new().append(true).open(&rollout).unwrap();
        writeln!(file, "{line}").unwrap();
    };
    append(&cx_line(&iso(19), "response_item", r#"{"type":"message","role":"user"}"#));
    append(&cx_usage(&iso(14), 300));
    let after = scan(&mut state);
    // The new 5 s request runs at 60 tok/s, while the previous 10 s request
    // runs at 30 tok/s. The 30 s sliding window reports their combined
    // 600 tokens / 15 s = 40 tok/s instead of jumping on one request.
    assert_eq!(after["latest_gen_rate"], 40.0);
    assert_eq!(after["sample_at"], now.timestamp() - 14);
    assert_eq!(after["output"], 600);
    append(&cx_token_count(&iso(10), 300));
    append(&cx_token_count(&iso(9), 300));
    let duplicate = scan(&mut state);
    assert_eq!(duplicate["output"], 600, "repeated token_count telemetry must not double count");
    assert_eq!(duplicate["latest_gen_rate"], 40.0);
    append(&cx_token_count(&iso(8), 5));
    let untimed = scan(&mut state);
    assert_eq!(untimed["output"], 605);
    assert_eq!(untimed["latest_gen_rate"], 40.0, "an untimed update must not hide the last measurement");
    assert_eq!(untimed["sample_at"], now.timestamp() - 14);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn scanning_two_profiles_keeps_both_incremental_offsets() {
    let dir = tempfile_dir();
    let first = dir.join("first");
    let second = dir.join("second");
    let now = chrono::Local::now();
    for (i, home) in [&first, &second].into_iter().enumerate() {
        write_file(&home.join("sessions").join(format!("rollout-test-{i}.jsonl")), &[
            codex_token_line(100, 0, 0, 50, &omp_iso(now, 60, 0)),
        ]);
    }
    let homes = [first, second];
    let mut state = AnalyticsState::default();
    assert!(state.scan_all(&[], &homes, &[], &[], &[], now.timestamp()));
    assert!(state.files.values().all(|file| file.offset > 0 && file.records.len() == 1));
    assert!(!state.scan_all(&[], &homes, &[], &[], &[], now.timestamp()));
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn weekly_peak_is_a_sliding_window_and_compares_only_the_selected_account() {
    let local = chrono::Local.with_ymd_and_hms(2026, 11, 25, 12, 0, 0).unwrap();
    let edge = local.timestamp().div_euclid(18_000) * 18_000;
    let days = (0..7).map(|offset| (local.date_naive() - chrono::Duration::days(3 - offset))
        .format("%Y-%m-%d").to_string()).collect::<Vec<_>>();
    let result = crate::analytics::build_weekly_quota(&days, vec![
        (edge - 30, "codex", "work", 400),
        (edge + 30, "codex", "other", 900),
        (edge + 60, "codex", "work", 500),
        (edge + 18_000 + 60, "codex", "work", 100),
    ], "monday");
    let provider = &result.iter().find(|row| row["providers"]["codex"].is_object()).unwrap()["providers"]["codex"];
    assert_eq!(provider["total"], 1900);
    assert_eq!(provider["peak5h"], 1800);
    assert_eq!(provider["accounts"]["work"]["total"], 1000);
    assert_eq!(provider["accounts"]["work"]["peak5h"], 900);
    assert_eq!(provider["accounts"]["other"]["peak5h"], 900);
}

#[test]
fn kimi_line_normalizes_millis_and_rejects_out_of_range() {
    // 毫秒时间戳按秒解释
    let ms_line = r#"{"type":"usage.record","usageScope":"turn","time":1789000005700,"model":"m1","usage":{"inputOther":1}}"#;
    let record = crate::analytics::parse_kimi_line(ms_line).expect("ms line should parse");
    assert_eq!(record.ts, 1_789_000_005);
    // 超出合理范围的脏数据丢弃
    let huge = r#"{"type":"usage.record","usageScope":"turn","time":99999999999999,"usage":{}}"#;
    assert!(crate::analytics::parse_kimi_line(huge).is_none());
}

fn write_file(path: &Path, lines: &[String]) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, lines.join("\n") + "\n").unwrap();
}

#[test]
fn scan_is_incremental_and_survives_truncation_and_deletion() {
    let dir = tempfile_dir();
    let home = dir.join("home");
    let wire = home
        .join(".kimi-code")
        .join("sessions")
        .join("session_a")
        .join("wire.jsonl");
    write_file(&wire, &[kimi_line(1_789_000_000, "m1", 100, 50, 200, 10)]);

    let mut state = AnalyticsState::default();
    assert!(state.scan(&[home.join(".kimi-code")], &[], &[], 1_789_100_000));
    assert_eq!(state.files.values().next().unwrap().records.len(), 1);

    // 无新增：不产生重复记录
    assert!(!state.scan(&[home.join(".kimi-code")], &[], &[], 1_789_100_000));
    assert_eq!(state.files.values().next().unwrap().records.len(), 1);

    // 追加后只读新增部分
    let mut content = std::fs::read_to_string(&wire).unwrap();
    content.push_str(&kimi_line(1_789_001_000, "m1", 1, 0, 0, 0));
    content.push('\n');
    std::fs::write(&wire, &content).unwrap();
    assert!(state.scan(&[home.join(".kimi-code")], &[], &[], 1_789_100_000));
    assert_eq!(state.files.values().next().unwrap().records.len(), 2);

    // 截断重写：旧记录作废
    std::fs::write(&wire, kimi_line(1_789_002_000, "m1", 5, 0, 0, 0) + "\n").unwrap();
    assert!(state.scan(&[home.join(".kimi-code")], &[], &[], 1_789_100_000));
    let records = &state.files.values().next().unwrap().records;
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].ts, 1_789_002_000);

    // 文件删除：记录保留（历史不缩水）
    std::fs::remove_file(&wire).unwrap();
    state.scan(&[home.join(".kimi-code")], &[], &[], 1_789_100_000);
    assert_eq!(state.files.values().next().unwrap().offset, -1);
    assert_eq!(state.files.values().next().unwrap().records.len(), 1);
}

fn tempfile_dir() -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "env-tools-test-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn aggregate_matches_python_contract() {
    let dir = tempfile_dir();
    let home = dir.join("home");
    let wire = home
        .join(".kimi-code")
        .join("sessions")
        .join("session_a")
        .join("wire.jsonl");
    // 时间戳按测试运行时的本地时区落在“今天”，与 Python 版测试一致
    let ts = chrono::Local
        .with_ymd_and_hms(2026, 9, 16, 8, 0, 0)
        .unwrap()
        .timestamp();
    write_file(
        &wire,
        &[
            // 通过 Kimi 使用不同模型，客户端筛选必须保留全部请求。
            kimi_line(ts, "kimi-for-coding", 100, 0, 0, 0),
            kimi_line(ts, "zai/glm-5.3-flash", 200, 0, 0, 0),
            kimi_line(ts, "deepseek/deepseek-v4-flash", 50, 0, 0, 0),
        ],
    );
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(
        home.join("session_index.jsonl"),
        format!(
            r#"{{"sessionId":"session_a","workDir":"/w/a/projects/demo"}}
"#
        ),
    )
    .unwrap();

    let mut state = AnalyticsState::default();
    state.scan(&[home.join(".kimi-code")], &[], &[], 1_789_100_000);

    let now = chrono::Local
        .with_ymd_and_hms(2026, 9, 16, 12, 0, 0)
        .unwrap();
    let all = state.aggregate(7, "all", now);
    assert_eq!(all["agents"], serde_json::json!(["kimi"]));
    let rank = &all["agent_rank"][0];
    assert_eq!(rank["agent"], "kimi");
    assert_eq!(rank["total"], 350);
    assert_eq!(rank["requests"], 3);
    let kimi = state.aggregate(7, "kimi", now);
    assert_eq!(kimi["kpi"]["today_total"], 350);
    assert_eq!(kimi["model_rank"].as_array().unwrap().len(), 3);
    assert_eq!(kimi["sessions"][0]["agent"], "kimi");
    assert_eq!(kimi["kpi"]["rate"]["latest_sessions"][0]["agent"], "kimi");
    let period = crate::analytics::Period { start: None, end: now.date_naive() };
    let page = crate::analytics::Page::parse(&std::collections::HashMap::from([("page".into(), "1".into())])).unwrap();
    let result = state.history_report(period, Some(&page), "kimi", now, "monday");
    assert_eq!(result["session_total"], 350);
    assert_eq!(result["sessions"][0]["agent"], "kimi");
    assert_eq!(result["sessions"][0]["models"].as_array().unwrap().len(), 3);

    // KPI 汇总（窗口内全部来源）
    assert_eq!(all["kpi"]["today_total"], 350);
    assert_eq!(all["kpi"]["active_sessions"], 1);
    assert_eq!(all["daily"][6]["requests"], 3);
}

#[test]
fn rate_card_shows_latest_requested_model() {
    let dir = tempfile_dir();
    let home = dir.join("home");
    let wire = home
        .join(".kimi-code")
        .join("sessions")
        .join("session_a")
        .join("wire.jsonl");
    let ts = chrono::Local
        .with_ymd_and_hms(2026, 9, 16, 8, 0, 0)
        .unwrap()
        .timestamp();
    write_file(
        &wire,
        &[
            // 旧模型贡献绝大部分 token，最新一条记录才换用新模型：
            // 速率卡模型应跟随最近一次请求，而非 token 占比最高者
            kimi_line(ts, "kimi-code/k3-256k", 100_000, 0, 0, 0),
            kimi_line(ts + 60, "kimi-code/k3", 0, 10, 0, 0),
            kimi_line(ts + 120, "kimi-code/k3", 0, 10, 0, 0),
        ],
    );
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(
        home.join("session_index.jsonl"),
        "{\"sessionId\":\"session_a\",\"workDir\":\"/w/a/projects/demo\"}\n",
    )
    .unwrap();

    let mut state = AnalyticsState::default();
    state.scan(&[home.join(".kimi-code")], &[], &[], 1_789_100_000);
    let now = chrono::Local
        .with_ymd_and_hms(2026, 9, 16, 12, 0, 0)
        .unwrap();
    let all = state.aggregate(7, "all", now);
    assert_eq!(
        all["kpi"]["rate"]["latest_sessions"][0]["model"],
        "kimi-code/k3"
    );
    // 速率取最新模型自己的活跃时段（20 output / 60s），不是整段会话
    //（20 output / 120s）；kimi 源无逐请求计时，gen_rate 为空
    assert_eq!(all["kpi"]["rate"]["latest_sessions"][0]["rate"], 0.33);
    assert!(all["kpi"]["rate"]["latest_sessions"][0]["gen_rate"].is_null());
    // token 占比口径仍保留在 model_rank（k3-256k 居首）
    assert_eq!(all["model_rank"][0]["model"], "kimi-code/k3-256k");
}

#[test]
fn rate_card_labels_cli_not_model_vendor_prefix() {
    let dir = tempfile_dir();
    let home = dir.join("home");
    let wire = home
        .join(".kimi-code")
        .join("sessions")
        .join("session_a")
        .join("wire.jsonl");
    let ts = chrono::Local
        .with_ymd_and_hms(2026, 9, 16, 8, 0, 0)
        .unwrap()
        .timestamp();
    // 供应商前缀保留在模型名中，客户端始终为 Kimi Code。
    write_file(&wire, &[kimi_line(ts, "deepseek/k3.1-pro", 100, 20, 0, 0)]);
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(
        home.join("session_index.jsonl"),
        "{\"sessionId\":\"session_a\",\"workDir\":\"/w/a/projects/e-wagon\"}\n",
    )
    .unwrap();

    let mut state = AnalyticsState::default();
    state.scan(&[home.join(".kimi-code")], &[], &[], 1_789_100_000);
    let now = chrono::Local
        .with_ymd_and_hms(2026, 9, 16, 12, 0, 0)
        .unwrap();
    let all = state.aggregate(7, "all", now);
    let latest = &all["kpi"]["rate"]["latest_sessions"][0];
    assert_eq!(latest["cli"], "kimi");
    assert_eq!(latest["agent"], "kimi");
    assert_eq!(latest["model"], "deepseek/k3.1-pro");
    assert_eq!(all["sessions"][0]["cli"], "kimi");
    let active = &all["kpi"]["rate"]["active_1d"]["projects"][0]["sessions"][0];
    assert_eq!(active["cli"], "kimi");
}

#[test]
fn scan_cache_roundtrip_survives_restart() {
    let dir = tempfile_dir();
    let home = dir.join("home");
    let wire = home
        .join(".kimi-code")
        .join("sessions")
        .join("session_a")
        .join("wire.jsonl");
    let ts = chrono::Local
        .with_ymd_and_hms(2026, 9, 16, 8, 0, 0)
        .unwrap()
        .timestamp();
    write_file(&wire, &[kimi_line(ts, "m1", 100, 10, 0, 0)]);
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(
        home.join("session_index.jsonl"),
        "{\"sessionId\":\"session_a\",\"workDir\":\"/w/a/projects/demo\"}\n",
    )
    .unwrap();
    let cache = dir.join("scan-cache-local.json");
    let now = chrono::Local
        .with_ymd_and_hms(2026, 9, 16, 12, 0, 0)
        .unwrap();

    // 第一个"进程"：缓存不存在时水合静默跳过，冷扫后落盘
    let mut first = AnalyticsState::default();
    first.hydrate_once(&cache);
    first.scan(&[home.join(".kimi-code")], &[], &[], now.timestamp());
    first.save_cache(&cache);
    let cold = first.aggregate(7, "all", now);
    assert_eq!(cold["kpi"]["today_total"], 110);

    // 第二个"进程"：水合 → 扫描读 0 新字节 → 结果一致、记录不翻倍
    let mut second = AnalyticsState::default();
    second.hydrate_once(&cache);
    second.scan(&[home.join(".kimi-code")], &[], &[], now.timestamp());
    let warm = second.aggregate(7, "all", now);
    assert_eq!(warm["kpi"]["today_total"], 110);
    assert_eq!(warm["kpi"]["active_sessions"], 1);
    assert_eq!(warm["sessions"].as_array().unwrap().len(), 1);

    // 追加一条后第三个"进程"只读增量字节：总量正确累加
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&wire)
        .unwrap();
    writeln!(file, "{}", kimi_line(ts + 3600, "m1", 50, 5, 0, 0)).unwrap();
    drop(file);
    let mut third = AnalyticsState::default();
    third.hydrate_once(&cache);
    third.scan(&[home.join(".kimi-code")], &[], &[], now.timestamp());
    let appended = third.aggregate(7, "all", now);
    assert_eq!(appended["kpi"]["today_total"], 165);
}

#[test]
fn quota_scans_do_not_index_twice_and_recent_cache_can_seed_history() {
    use crate::analytics::Period;
    let dir = tempfile_dir();
    let home = dir.join(".kimi-code");
    let wire = home.join("sessions/session_recent/wire.jsonl");
    let cache = dir.join("scan-cache-local.json");
    let homes = std::slice::from_ref(&home);
    let now = chrono::Local.with_ymd_and_hms(2026, 12, 1, 12, 0, 0).unwrap();
    let period = Period { start: None, end: now.date_naive() };
    let row = kimi_line(now.timestamp(), "kimi", 10, 20, 30, 40);
    write_file(&wire, std::slice::from_ref(&row));
    let mut quota = AnalyticsState::default();
    quota.hydrate_quota_once(&cache);
    quota.scan(homes, &[], &[], now.timestamp());
    quota.save_cache(&cache);
    assert!(!cache.with_extension("daily.json").exists());

    let mut state = AnalyticsState::default();
    state.hydrate_once(&cache);
    append_lines(&wire, &[row]);
    state.scan(homes, &[], &[], now.timestamp());
    let report = state.history_report(period, None, "all", now, "monday");
    assert_eq!(report["daily"][0]["total"], 200);
    assert_eq!(report["daily"][0]["requests"], 2);
    // An unfinished rewrite cannot silently erase the old index.
    std::fs::write(&wire, "{").unwrap();
    state.scan(homes, &[], &[], now.timestamp());
    assert_eq!(state.history_report(period, None, "all", now, "monday")["daily"][0]["total"], 200);
    write_file(&wire, &[kimi_line(now.timestamp(), "kimi", 30, 0, 0, 0)]);
    state.scan(homes, &[], &[], now.timestamp());
    assert_eq!(state.history_report(period, None, "all", now, "monday")["daily"][0]["total"], 30);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn history_backfills_before_pruning_and_survives_restart_append_and_removed_logs() {
    use crate::analytics::{Page, Period};
    let dir = tempfile_dir();
    let home = dir.join(".kimi-code");
    let wire = home.join("sessions/session_a/wire.jsonl");
    let cache = dir.join("scan-cache-aggregate.json");
    let old = chrono::Local.with_ymd_and_hms(2024, 2, 29, 12, 0, 0).unwrap();
    let now = chrono::Local.with_ymd_and_hms(2026, 3, 1, 15, 0, 0).unwrap();
    let homes = std::slice::from_ref(&home);
    let all = Period { start: None, end: now.date_naive() };
    let leap = Period { start: Some(old.date_naive()), end: old.date_naive() };
    let mut engine = AnalyticsState::default();
    write_file(&wire, &[
        kimi_line(old.timestamp(), "early", 40, 5, 0, 0),
        kimi_line(now.timestamp(), "new", 50, 20, 50, 0),
    ]);
    engine.scan(homes, &[], &[], now.timestamp());
    assert_eq!(engine.files.values().next().unwrap().records.len(), 1);
    engine.save_cache(&cache);
    // Simulate an older installation that has only the bounded v5 cache.
    std::fs::remove_file(cache.with_extension("daily.json")).unwrap();
    let mut migrated = AnalyticsState::default();
    migrated.hydrate_once(&cache);
    migrated.scan(homes, &[], &[], now.timestamp());
    let report = migrated.history_report(all, None, "all", now, "monday");
    assert_eq!(report["date_range"], serde_json::json!(["2024-02-29", "2026-03-01"]));
    assert_eq!(report["days"], 732);
    assert_eq!(report["daily"][0]["total"], 45);
    assert_eq!(report["daily"][731]["total"], 120);
    assert_eq!(report["project_rank"][0]["total"], 165);
    let custom = migrated.history_report(leap, None, "kimi", now, "monday");
    assert_eq!(custom["days"], 1);
    assert_eq!(custom["models"], serde_json::json!(["early"]));
    assert_eq!(custom["kpi"]["today_total"], 120);
    assert_eq!(custom["today_cache_rate"], 0.5);
    assert_eq!(custom["calendar"]["days"], serde_json::json!([["2024-02-29",45,1]]));
    migrated.save_cache(&cache);
    append_lines(&wire, &[kimi_line(now.timestamp(), "new", 3, 2, 0, 0)]);
    let mut warm = AnalyticsState::default();
    warm.hydrate_once(&cache);
    warm.scan(homes, &[], &[], now.timestamp());
    warm.save_cache(&cache);
    std::fs::remove_file(&wire).unwrap();
    let mut recovered = AnalyticsState::default();
    recovered.hydrate_once(&cache);
    recovered.scan(homes, &[], &[], now.timestamp());
    let query = Page::parse(&[("page".into(), "1".into())].into()).unwrap();
    let page = recovered.history_report(all, Some(&query), "all", now, "monday");
    assert_eq!(page["session_count"], 1);
    assert_eq!(page["session_total"], 170);
    assert_eq!(page["sessions"][0]["requests"], 3);
    assert_eq!(page["sessions"][0]["models"], serde_json::json!(["early","new"]));
    let other = recovered.history_report(all, Some(&query), "codex", now, "monday");
    assert_eq!(other["session_count"], 0);
    // A replaced log supersedes its previous contents, it is not counted twice.
    write_file(&wire, &[kimi_line(now.timestamp(), "new", 20, 10, 0, 0)]);
    recovered.scan(homes, &[], &[], now.timestamp());
    assert_eq!(recovered.history_report(all, Some(&query), "all", now, "monday")["session_total"], 30);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn rate_card_prefers_main_agent_over_subagent() {
    let dir = tempfile_dir();
    let home = dir.join("home");
    let base = home
        .join(".kimi-code")
        .join("sessions")
        .join("session_a")
        .join("agents");
    let ts = chrono::Local
        .with_ymd_and_hms(2026, 9, 16, 8, 0, 0)
        .unwrap()
        .timestamp();
    // 主代理 8:00 已切到 k3；子代理 9:00 仍带切换前的旧模型产记录（更新但不算数）
    write_file(
        &base.join("main").join("wire.jsonl"),
        &[kimi_line(ts, "kimi-code/k3", 10, 0, 0, 0)],
    );
    write_file(
        &base.join("agent-9").join("wire.jsonl"),
        &[kimi_line(ts + 3600, "kimi-code/k3-256k", 100_000, 0, 0, 0)],
    );
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(
        home.join("session_index.jsonl"),
        "{\"sessionId\":\"session_a\",\"workDir\":\"/w/a/projects/demo\"}\n",
    )
    .unwrap();

    let mut state = AnalyticsState::default();
    state.scan(&[home.join(".kimi-code")], &[], &[], 1_789_100_000);
    let now = chrono::Local
        .with_ymd_and_hms(2026, 9, 16, 12, 0, 0)
        .unwrap();
    let all = state.aggregate(7, "all", now);
    assert_eq!(
        all["kpi"]["rate"]["latest_sessions"][0]["model"], "kimi-code/k3",
        "主代理模型优先于时间更新的子代理"
    );
}

fn append_lines(path: &Path, lines: &[String]) {
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new().append(true).open(path).unwrap();
    for line in lines {
        writeln!(file, "{line}").unwrap();
    }
}

#[test]
fn codex_model_persists_across_incremental_chunks_and_restart() {
    // 回归：token_count 行自身不带模型名，模型只在 turn_context 等行出现。
    // 增量扫描只读新增字节，段内没有带模型的行时曾把记录落成 (unknown)
    let dir = tempfile_dir();
    let home = dir.join("home");
    let rollout = home
        .join(".codex")
        .join("sessions")
        .join("2026")
        .join("09")
        .join("26")
        .join("rollout-2026-09-26T08-00-00-01a0test-0000-0000-00000000beef.jsonl");
    let ctx = cx_line(
        "2026-09-26T08:00:00.000Z",
        "turn_context",
        r#"{"cwd":"/home/u/proj","model":"gpt-6.1-sol"}"#,
    );
    write_file(&rollout, &[ctx, cx_token_count("2026-09-26T08:00:06.100Z", 100)]);

    let models_of = |state: &AnalyticsState| -> Vec<String> {
        state
            .files
            .values()
            .flat_map(|f| f.records.iter().map(|r| r.model.clone()))
            .collect()
    };

    let mut state = AnalyticsState::default();
    assert!(state.scan(&[], &[home.join(".codex")], &[], 1_790_900_000));
    assert_eq!(models_of(&state), ["gpt-6.1-sol"]);

    // 增量段以裸 token_count 开头（上一批已读过模型行）：沿用持久化的当前模型；
    // 段内出现新 turn_context 则正常换模
    append_lines(
        &rollout,
        &[
            cx_token_count("2026-09-26T08:05:06.100Z", 50),
            cx_line(
                "2026-09-26T08:05:30.000Z",
                "turn_context",
                r#"{"cwd":"/home/u/proj","model":"gpt-5.6-sol"}"#,
            ),
            cx_token_count("2026-09-26T08:05:36.100Z", 25),
        ],
    );
    assert!(state.scan(&[], &[home.join(".codex")], &[], 1_790_900_000));
    assert_eq!(
        models_of(&state),
        ["gpt-6.1-sol", "gpt-6.1-sol", "gpt-5.6-sol"],
        "增量段裸 token_count 不再是 (unknown)"
    );

    // 进程重启（扫描缓存水合）后续扫：当前模型随缓存落盘，仍不断档
    let cache = dir.join("scan-cache-local.json");
    state.save_cache(&cache);
    append_lines(&rollout, &[cx_token_count("2026-09-26T08:06:06.100Z", 10)]);
    let mut second = AnalyticsState::default();
    second.hydrate_once(&cache);
    second.scan(&[], &[home.join(".codex")], &[], 1_790_900_000);
    assert_eq!(
        models_of(&second),
        ["gpt-6.1-sol", "gpt-6.1-sol", "gpt-5.6-sol", "gpt-5.6-sol"],
        "重启续扫沿用缓存里的当前模型"
    );
}

#[test]
fn active_1d_groups_projects_sessions_and_models() {
    let dir = tempfile_dir();
    let home = dir.join("home");
    let kimi_home = home.join(".kimi-code");
    let ts = chrono::Local
        .with_ymd_and_hms(2026, 9, 16, 8, 0, 0)
        .unwrap()
        .timestamp();
    // alpha：近窗内两条记录（两个模型各一条）
    write_file(
        &kimi_home.join("sessions").join("session_a").join("wire.jsonl"),
        &[
            kimi_line(ts, "kimi-code/k3", 0, 30, 0, 0),
            kimi_line(ts + 60, "kimi-code/k3-256k", 0, 30, 0, 0),
        ],
    );
    // beta：近窗内一条记录
    write_file(
        &kimi_home.join("sessions").join("session_b").join("wire.jsonl"),
        &[kimi_line(ts + 90, "deepseek/deepseek-v4-flash", 0, 10, 0, 0)],
    );
    // alpha 的旧会话：超出 1 天窗，不应出现在活跃视图
    write_file(
        &kimi_home.join("sessions").join("session_c").join("wire.jsonl"),
        &[kimi_line(ts - 26 * 3600, "kimi-code/k3", 0, 999, 0, 0)],
    );
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(
        kimi_home.join("session_index.jsonl"),
        "{\"sessionId\":\"session_a\",\"workDir\":\"/w/a/projects/alpha\"}\n\
         {\"sessionId\":\"session_b\",\"workDir\":\"/w/a/projects/beta\"}\n\
         {\"sessionId\":\"session_c\",\"workDir\":\"/w/a/projects/alpha\"}\n",
    )
    .unwrap();

    let now = chrono::Local
        .with_ymd_and_hms(2026, 9, 16, 8, 2, 0)
        .unwrap();
    let mut state = AnalyticsState::default();
    state.scan(&[kimi_home], &[], &[], now.timestamp());
    let all = state.aggregate(7, "all", now);
    let active = &all["kpi"]["rate"]["active_1d"];
    assert_eq!(active["window_seconds"], 86_400);
    assert_eq!(active["tokens"], 70, "窗口总量不含超窗旧会话");

    let projects = active["projects"].as_array().unwrap();
    assert_eq!(projects.len(), 2, "超窗会话不产生项目条目");
    // v0.7.26：项目按最近活跃降序——beta(ts+90) 比 alpha(ts+60) 新故排前，
    // 尽管 token 更少（alpha=60 > beta=10）
    assert_eq!(projects[0]["name"], "beta");
    assert_eq!(projects[0]["tokens"], 10);
    assert_eq!(projects[0]["path"], "/w/a/projects/beta");
    assert_eq!(projects[1]["name"], "alpha");
    assert_eq!(projects[1]["tokens"], 60);
    assert_eq!(projects[1]["path"], "/w/a/projects/alpha");

    // 会话级：速率 = output ÷ 活跃时段 = 60 / 60s
    let sessions = projects[1]["sessions"].as_array().unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0]["session_id"], "session_a");
    assert_eq!(sessions[0]["rate"], 1.0);
    assert!(sessions[0]["gen_rate"].is_null(), "kimi 源无逐请求计时");

    // 模型级：按最近使用降序（最新模型置顶），单记录模型速率为空
    let models = sessions[0]["models"].as_array().unwrap();
    assert_eq!(models.len(), 2);
    assert_eq!(models[0]["model"], "kimi-code/k3-256k");
    assert_eq!(models[0]["output"], 30);
    assert!(models[0]["rate"].is_null());
    assert_eq!(models[1]["model"], "kimi-code/k3");

    // beta 会话由 Kimi 发起，即使使用了 DeepSeek。
    let beta_sessions = projects[0]["sessions"].as_array().unwrap();
    assert_eq!(beta_sessions[0]["agent"], "kimi");
}

#[test]
fn omp_sessions_ingest_usage_cwd_and_tpot() {
    let dir = tempfile_dir();
    let omp_home = dir.join("home").join(".omp");
    let sess_dir = omp_home.join("agent").join("sessions").join("-Desktop");
    // omp 会话 JSONL：session 行给 cwd；model_change 行不参与用量归因
    //（assistant 消息自带模型与完整 usage）；user 消息无 usage 应被忽略
    write_file(
        &sess_dir.join("2026-10-11T12-52-59-489Z_01a12b06-0de1-751a-be6b-8be26338e1a4.jsonl"),
        &[
            r#"{"type":"session","version":3,"id":"01a12b06-0de1-751a-be6b-8be26338e1a4","timestamp":"2026-10-11T12:52:59.489Z","cwd":"C:\\Users\\Salmos\\Desktop"}"#
                .to_string(),
            r#"{"type":"model_change","id":"4320666b","parentId":null,"timestamp":"2026-10-11T12:52:59.621Z","model":"deepseek/deepseek-v4-pro"}"#
                .to_string(),
            r#"{"type":"message","id":"fdb0a127","timestamp":"2026-10-11T12:54:36.504Z","message":{"role":"user","content":[{"type":"text","text":"hi"}]}}"#
                .to_string(),
            r#"{"type":"message","id":"784c121e","timestamp":"2026-10-11T12:54:45.215Z","message":{"role":"assistant","model":"k3-256k","provider":"kimi-code","duration":8674.607,"usage":{"input":2356,"output":248,"cacheRead":4864,"cacheWrite":0,"totalTokens":7468}}}"#
                .to_string(),
        ],
    );

    let now = chrono::Local
        .with_ymd_and_hms(2026, 10, 11, 14, 0, 0)
        .unwrap();
    let mut state = AnalyticsState::default();
    state.scan_all(&[], &[], &[], &[omp_home], &[], now.timestamp());
    let all = state.aggregate(7, "all", now);

    let sessions = all["sessions"].as_array().unwrap();
    assert_eq!(sessions.len(), 1, "一条 assistant usage 记录 = 一行会话");
    let row = &sessions[0];
    assert_eq!(row["session_id"], "01a12b06-0de1-751a-be6b-8be26338e1a4");
    assert_eq!(row["agent"], "omp", "omp 源整体归 omp，不按底层模型归并");
    assert_eq!(row["project"], "Desktop");
    assert_eq!(row["work_dir"], r"C:\Users\Salmos\Desktop");
    assert_eq!(row["models"][0], "kimi-code/k3-256k", "provider/model 合成命名");
    assert_eq!(row["input"], 2356);
    assert_eq!(row["output"], 248);
    assert_eq!(row["cache_read"], 4864);
    assert_eq!(row["total"], 7468);
    // TPOT：output ÷ duration = 248 / 8.674607s
    let gen_rate = row["gen_rate"].as_f64().expect("omp 有逐请求时长，gen_rate 必得");
    assert!((gen_rate - 248.0 / 8.674_607).abs() < 0.05);

    // agent 筛选：omp 命中；底层 provider 是 kimi 也不混入 kimi 统计
    let omp_only = state.aggregate(7, "omp", now);
    assert_eq!(omp_only["sessions"].as_array().unwrap().len(), 1);
    assert_eq!(omp_only["kpi"]["today_total"], 7468);
    let kimi_only = state.aggregate(7, "kimi", now);
    assert_eq!(kimi_only["sessions"].as_array().unwrap().len(), 0);
}

#[test]
fn kimi_work_sessions_ingest_usage_cwd_and_identity() {
    let dir = tempfile_dir();
    let work_home = dir.join("home").join("kimi-work");
    let now = chrono::Local
        .with_ymd_and_hms(2026, 10, 29, 14, 0, 0)
        .unwrap();
    let ts = now.timestamp() * 1000;
    let conv_dir = work_home
        .join("sessions")
        .join("wd_demo_123")
        .join("conv-work-1")
        .join("agents")
        .join("main");
    write_file(
        &conv_dir.join("wire.jsonl"),
        &[
            format!(r#"{{"type":"llm.request","time":{}}}"#, ts - 2000),
            kimi_line(ts, "k3-agent", 100, 50, 20, 0),
        ],
    );
    let title_dir = work_home
        .join("sessions")
        .join("wd_demo_123")
        .join("ctitle-title-1")
        .join("agents")
        .join("main");
    write_file(
        &title_dir.join("wire.jsonl"),
        &[kimi_line(ts + 1000, "k2d6-agent", 5, 6, 0, 0)],
    );
    write_file(
        &work_home.join("session_index.jsonl"),
        &[
            r#"{"sessionId":"conv-work-1","workDir":"C:/work/demo"}"#.to_string(),
            r#"{"sessionId":"ctitle-title-1","workDir":"C:/work/demo"}"#.to_string(),
        ],
    );

    let mut state = AnalyticsState::default();
    state.scan_all(&[], &[], &[], &[], &[work_home], now.timestamp());
    let all = state.aggregate(7, "all", now);
    let sessions = all["sessions"].as_array().unwrap();
    assert_eq!(sessions.len(), 2);
    let conv = sessions
        .iter()
        .find(|row| row["session_id"] == "conv-work-1")
        .unwrap();
    assert_eq!(conv["agent"], "kimi-work");
    assert_eq!(conv["project"], "demo");
    assert_eq!(conv["work_dir"], "C:/work/demo");
    assert_eq!(conv["input"], 100);
    assert_eq!(conv["output"], 50);
    assert_eq!(conv["cache_read"], 20);
    assert_eq!(conv["total"], 170);
    assert!((conv["gen_rate"].as_f64().unwrap() - 25.0).abs() < 0.05);
    assert!(sessions
        .iter()
        .any(|row| row["session_id"] == "ctitle-title-1" && row["total"] == 11));

    let work_only = state.aggregate(7, "kimi-work", now);
    assert_eq!(work_only["sessions"].as_array().unwrap().len(), 2);
    assert_eq!(work_only["kpi"]["today_total"], 181);
    let kimi_only = state.aggregate(7, "kimi", now);
    assert_eq!(kimi_only["sessions"].as_array().unwrap().len(), 0);
}

/// 新版 kimi code（k3.1+）事件体系：llm.request 消失，模型步骤以
/// context.append_loop_event 内嵌 event.type=="step.begin" 开始。
/// 验证 step.begin → usage.record 配对产生 gen_seconds（TPOT 口径恢复）
#[test]
fn kimi_step_begin_pairs_usage_record_for_tpot() {
    let dir = tempfile_dir();
    let kimi_home = dir.join("home").join(".kimi-code");
    let sess_dir = kimi_home
        .join("sessions")
        .join("session_step")
        .join("agents")
        .join("main");
    let now = chrono::Local
        .with_ymd_and_hms(2026, 11, 15, 12, 0, 0)
        .unwrap();
    let ts = now.timestamp() * 1000;
    // 新版序列：step.begin → content.part → usage.record（同一模型步骤）
    write_file(
        &sess_dir.join("wire.jsonl"),
        &[
            format!(
                r#"{{"type":"context.append_loop_event","agentId":"main","event":{{"type":"step.begin","uuid":"u1","turnId":"0","step":1}},"time":{}}}"#,
                ts - 6000
            ),
            format!(
                r#"{{"type":"context.append_loop_event","agentId":"main","event":{{"type":"content.part","uuid":"c1","turnId":"0"}},"time":{}}}"#,
                ts
            ),
            kimi_line(ts, "kimi-code/k3.1-pro", 800, 180, 500, 0),
            // 下一步：工具产出后新的 step.begin，再一条 usage（时长 2s）
            format!(
                r#"{{"type":"context.append_loop_event","agentId":"main","event":{{"type":"tool.result","turnId":"0"}},"time":{}}}"#,
                ts + 1000
            ),
            format!(
                r#"{{"type":"context.append_loop_event","agentId":"main","event":{{"type":"step.begin","uuid":"u2","turnId":"0","step":2}},"time":{}}}"#,
                ts + 2000
            ),
            kimi_line(ts + 4000, "kimi-code/k3.1-pro", 100, 70, 0, 0),
        ],
    );
    write_file(
        &kimi_home.join("session_index.jsonl"),
        &[r#"{"sessionId":"session_step","workDir":"E:/Proj/Robo-GNSS"}"#.to_string()],
    );

    let mut state = AnalyticsState::default();
    state.scan_all(&[kimi_home], &[], &[], &[], &[], now.timestamp() + 10);
    let all = state.aggregate(7, "all", chrono::Local.timestamp_opt(now.timestamp() + 10, 0).unwrap());
    let sessions = all["sessions"].as_array().unwrap();
    assert_eq!(sessions.len(), 1);
    let row = &sessions[0];
    // 两条请求各配对成功：gen_seconds = 6s + 2s = 8s，output = 250
    // gen_rate = 250 / 8 = 31.25 tok/s
    let gen_rate = row["gen_rate"].as_f64().expect("step.begin 配对后 gen_rate 必得");
    assert!((gen_rate - 31.25).abs() < 0.05, "gen_rate = {gen_rate}");
    // 墙钟口径独立成立：250 tok ÷ 4s 跨度 = 62.5（与 gen_rate 各自计算）
    assert!((row["rate"].as_f64().unwrap() - 62.5).abs() < 0.05);
}

/// 配额厂商归因 + 滚动 token 汇总（额度估算的数据基础）：
/// kimi/codex/zcode 直归；omp 按底层模型前缀归并（kimi→kimi、gpt→codex）；
/// deepseek 模型经 omp 使用不参与估算；cutoff 之外的记录不计入
#[test]
fn rolling_quota_tokens_attributes_sources_and_omp_models() {
    use crate::analytics::{quota_provider_of, Source};
    // 归因单元
    assert_eq!(quota_provider_of(Source::Kimi, "kimi-code/k3"), Some("kimi"));
    assert_eq!(quota_provider_of(Source::KimiWork, "k3-agent"), Some("kimi"));
    assert_eq!(quota_provider_of(Source::Codex, "gpt-6.1-sol"), Some("codex"));
    assert_eq!(quota_provider_of(Source::ZCode, "glm-4.7"), Some("glm"));
    assert_eq!(quota_provider_of(Source::Omp, "kimi-code/k3-256k"), Some("kimi"));
    assert_eq!(quota_provider_of(Source::Omp, "gpt-6.1-sol"), Some("codex"));
    assert_eq!(quota_provider_of(Source::Omp, "glm-4.7"), Some("glm"));
    assert_eq!(quota_provider_of(Source::Omp, "deepseek-v4-pro"), None);
    assert_eq!(quota_provider_of(Source::Dsh, "kimi-code/k3"), Some("kimi"));
    assert_eq!(quota_provider_of(Source::Dsh, "gpt-6.1-sol"), Some("codex"));
    assert_eq!(quota_provider_of(Source::Dsh, "glm-4.7"), Some("glm"));
    assert_eq!(quota_provider_of(Source::Dsh, "deepseek-v4-pro"), None);

    let dir = tempfile_dir();
    let kimi_home = dir.join("kimi");
    let omp_home = dir.join("omp");
    let now = chrono::Local
        .with_ymd_and_hms(2026, 11, 16, 12, 0, 0)
        .unwrap();
    let ts = now.timestamp() * 1000;
    // kimi 会话：窗口内 1000 tok + 窗口外（2h 前）500 tok
    write_file(
        &kimi_home.join("sessions").join("session_r1").join("agents").join("main").join("wire.jsonl"),
        &[
            kimi_line(ts - 1000, "kimi-code/k3", 600, 400, 0, 0),
            kimi_line(ts - 2 * 3600 * 1000, "kimi-code/k3", 500, 0, 0, 0),
        ],
    );
    write_file(
        &kimi_home.join("session_index.jsonl"),
        &[r#"{"sessionId":"session_r1","workDir":"E:/p/a"}"#.to_string()],
    );
    // omp 会话：kimi 模型 300 tok（归 kimi 估算）+ gpt 模型 900 tok（归 codex）
    // + deepseek 模型 999 tok（不参与）
    let omp_sess = omp_home.join("agent").join("sessions").join("-p");
    write_file(
        &omp_sess.join(format!("{}_omp-r1.jsonl", omp_stamp(now, 3600))),
        &[
            format!(r#"{{"type":"session","version":3,"id":"omp-r1","timestamp":"{}","cwd":"E:/p/a"}}"#, omp_iso(now, 3600, 0)),
            format!(r#"{{"type":"message","id":"m1","timestamp":"{}","message":{{"role":"assistant","model":"k3-256k","provider":"kimi-code","usage":{{"input":200,"output":100,"cacheRead":0,"cacheWrite":0}}}}}}"#, omp_iso(now, 60, 0)),
            format!(r#"{{"type":"message","id":"m2","timestamp":"{}","message":{{"role":"assistant","model":"gpt-6.1-sol","provider":"openai-codex","usage":{{"input":600,"output":300,"cacheRead":0,"cacheWrite":0}}}}}}"#, omp_iso(now, 30, 0)),
            format!(r#"{{"type":"message","id":"m3","timestamp":"{}","message":{{"role":"assistant","model":"deepseek-v4-pro","provider":"deepseek","usage":{{"input":999,"output":0,"cacheRead":0,"cacheWrite":0}}}}}}"#, omp_iso(now, 15, 0)),
        ],
    );
    let mut state = AnalyticsState::default();
    state.scan_all(&[kimi_home], &[], &[], &[omp_home], &[], now.timestamp());
    // 近 1h：kimi = 1000（kimi 会话窗口内）+ 300（omp 的 kimi 模型）= 1300
    assert_eq!(state.rolling_quota_tokens("kimi", now.timestamp() - 3600), 1300);
    // 近 1h：codex = 900（omp 的 gpt 模型）
    assert_eq!(state.rolling_quota_tokens("codex", now.timestamp() - 3600), 900);
    // 近 3h：kimi 追加窗口外的 500
    assert_eq!(state.rolling_quota_tokens("kimi", now.timestamp() - 3 * 3600), 1800);

    for file in state.files.values_mut() {
        file.quota_account = "work".to_string();
        for record in &mut file.records {
            if record.quota_account.is_some() {
                record.quota_account = Some("work".into());
            }
        }
    }
    assert_eq!(state.rolling_quota_tokens_for_account("kimi", now.timestamp() - 3 * 3600, now.timestamp(), "work"), 1800);
    assert_eq!(state.rolling_quota_tokens_for_account("codex", now.timestamp() - 3600, now.timestamp(), "work"), 900);
    assert_eq!(state.rolling_quota_tokens_for_account("kimi", now.timestamp() - 3 * 3600, now.timestamp(), "default"), 0);
    // 快照前 60 秒截止：排除最后一秒的 1000，只保留 OMP 在边界上的 300。
    assert_eq!(state.rolling_quota_tokens_for_account("kimi", now.timestamp() - 3600, now.timestamp() - 60, "work"), 300);
    // 请求级账号优先于文件级 home 归因，未知/其他账号不会混入 work。
    for file in state.files.values_mut().filter(|file| file.source == Source::Kimi) {
        if let Some(record) = file.records.iter_mut().find(|record| record.input + record.output == 1000) {
            record.quota_account = Some("other".into());
        }
    }
    assert_eq!(state.rolling_quota_tokens_for_account("kimi", now.timestamp() - 3 * 3600, now.timestamp(), "work"), 800);
    assert_eq!(state.rolling_quota_tokens_for_account("kimi", now.timestamp() - 3 * 3600, now.timestamp(), "other"), 1000);
}

/// daily_quota：配额厂商口径逐日桶——不受 agent 筛选影响（选 kimi 时
/// codex/glm 的厂商桶仍在），omp 用量按底层模型归并到对应厂商
#[test]
fn daily_quota_buckets_survive_agent_filter_and_attribute_omp() {
    let dir = tempfile_dir();
    let kimi_home = dir.join("kimi");
    let omp_home = dir.join("omp");
    let now = chrono::Local
        .with_ymd_and_hms(2026, 11, 16, 12, 0, 0)
        .unwrap();
    let ts = now.timestamp() * 1000;
    write_file(
        &kimi_home.join("sessions").join("session_dq").join("agents").join("main").join("wire.jsonl"),
        &[kimi_line(ts, "kimi-code/k3", 1000, 500, 0, 0)],
    );
    write_file(
        &kimi_home.join("session_index.jsonl"),
        &[r#"{"sessionId":"session_dq","workDir":"E:/p/a"}"#.to_string()],
    );
    // omp：gpt 模型 900（归 codex）+ kimi 模型 300（归 kimi）
    let omp_sess = omp_home.join("agent").join("sessions").join("-p");
    write_file(
        &omp_sess.join(format!("{}_omp-dq.jsonl", omp_stamp(now, 3600))),
        &[
            format!(r#"{{"type":"session","version":3,"id":"omp-dq","timestamp":"{}","cwd":"E:/p/a"}}"#, omp_iso(now, 3600, 0)),
            format!(r#"{{"type":"message","id":"m1","timestamp":"{}","message":{{"role":"assistant","model":"gpt-6.1-sol","provider":"openai-codex","usage":{{"input":600,"output":300,"cacheRead":0,"cacheWrite":0}}}}}}"#, omp_iso(now, 60, 0)),
            format!(r#"{{"type":"message","id":"m2","timestamp":"{}","message":{{"role":"assistant","model":"k3-256k","provider":"kimi-code","usage":{{"input":200,"output":100,"cacheRead":0,"cacheWrite":0}}}}}}"#, omp_iso(now, 30, 0)),
        ],
    );
    let mut state = AnalyticsState::default();
    state.scan_all(&[kimi_home], &[], &[], &[omp_home], &[], now.timestamp());
    // agent=kimi 筛选下，daily_quota 仍包含 codex 厂商桶
    let agg = state.aggregate_with_week_start(
        7,
        "kimi",
        chrono::Local.timestamp_opt(now.timestamp(), 0).unwrap(),
        "monday",
    );
    let dq = &agg["daily_quota"];
    let today_key = dq.as_object().unwrap().keys().next().unwrap().clone();
    let day = &dq[&today_key];
    assert_eq!(day["kimi"].as_i64(), Some(1800), "kimi 桶 = kimi 会话 1500 + omp 的 kimi 模型 300");
    assert_eq!(day["codex"].as_i64(), Some(900), "agent 筛选为 kimi 时 codex 桶仍在");
    assert!(day.get("glm").is_none(), "无 glm 用量不出桶");
}

#[test]
fn dsh_sessions_ingest_usage_cwd_model_and_smoothed_rate() {
    let dir = tempfile_dir();
    let dsh_home = dir.join("dsh-home");
    let now = chrono::Local
        .with_ymd_and_hms(2026, 12, 14, 12, 0, 0)
        .unwrap();
    let ts = now.timestamp() * 1000;
    let sid = "dsh-session-1";
    let lines = vec![
        format!(
            r#"{{"type":"session","version":4,"id":"{sid}","createdAt":{},"cwd":"E:/proj/demo"}}"#,
            ts - 100_000
        ),
        format!(
            r#"{{"type":"model/selection","seq":1,"time":{},"data":{{"provider":"deepseek-official","model":"deepseek-flash"}}}}"#,
            ts - 99_000
        ),
        format!(
            r#"{{"type":"request/header","seq":2,"time":{},"data":{{"header":{{"config":{{"provider":"deepseek-official","model":"deepseek-flash"}}}}}}}}"#,
            ts - 10_000
        ),
        format!(
            r#"{{"type":"assistant/message","seq":3,"time":{ts},"data":{{"message":{{"id":"m1","role":"assistant","source":{{"kind":"model","provider":"deepseek-official","model":"deepseek-flash"}}}},"usage":{{"inputTokens":100,"outputTokens":100,"cacheReadTokens":20,"cacheWriteTokens":3,"totalTokens":223}},"stream":[{{"type":"chunk","time":{}}}]}}}}"#,
            ts - 2_000
        ),
        format!(
            r#"{{"type":"assistant/message","seq":4,"time":{},"data":{{"message":{{"id":"m2","role":"assistant","source":{{"kind":"model","provider":"deepseek-official","model":"deepseek-flash"}}}},"usage":{{"inputTokens":50,"outputTokens":60,"cacheReadTokens":32000,"cacheWriteTokens":0,"totalTokens":32110}},"stream":[{{"type":"chunk","time":{}}}]}}}}"#,
            ts + 5_000,
            ts + 2_000
        ),
    ];
    let session_file = dsh_home
        .join("sessions")
        .join("--E-proj-demo--")
        .join(sid)
        .join("session.v4.jsonl.zstd");
    std::fs::create_dir_all(session_file.parent().unwrap()).unwrap();
    let body = lines.join("\n") + "\n";
    std::fs::write(
        &session_file,
        zstd::stream::encode_all(body.as_bytes(), 3).unwrap(),
    )
    .unwrap();

    let now_ts = now.timestamp() + 10;
    let mut state = AnalyticsState::default();
    assert!(state.scan_all_full(&[], &[], &[], &[], &[], std::slice::from_ref(&dsh_home), &[], now_ts));
    let all = state.aggregate(7, "all", chrono::Local.timestamp_opt(now_ts, 0).unwrap());
    let sessions = all["sessions"].as_array().unwrap();
    assert_eq!(sessions.len(), 1, "one compressed DSH session produces one row");
    let row = &sessions[0];
    assert_eq!(row["session_id"], sid);
    assert_eq!(row["agent"], "dsh");
    assert_eq!(row["cli"], "dsh");
    assert_eq!(row["project"], "demo");
    assert_eq!(row["work_dir"], "E:/proj/demo");
    assert_eq!(row["models"][0], "deepseek-official/deepseek-flash");
    assert_eq!(row["input"], 150);
    assert_eq!(row["output"], 160);
    assert_eq!(row["cache_read"], 32020);
    assert_eq!(row["cache_creation"], 3);
    assert_eq!(row["total"], 32333);
    // Two close requests: 160 output over 5 generated seconds, not just the
    // latest request's 20 tok/s.
    let gen_rate = row["gen_rate"].as_f64().expect("dsh requests have timings");
    assert!((gen_rate - 32.0).abs() < 0.05, "gen_rate = {gen_rate}");
    let latest = all["kpi"]["rate"]["latest_sessions"][0]["latest_gen_rate"]
        .as_f64()
        .expect("smoothed latest rate");
    assert!((latest - 32.0).abs() < 0.05, "latest_gen_rate = {latest}");

    let dsh_only = state.aggregate(7, "dsh", chrono::Local.timestamp_opt(now_ts, 0).unwrap());
    assert_eq!(dsh_only["sessions"].as_array().unwrap().len(), 1);
    let deepseek_only = state.aggregate(7, "deepseek", chrono::Local.timestamp_opt(now_ts, 0).unwrap());
    assert_eq!(deepseek_only["sessions"].as_array().unwrap().len(), 0);

    // Recompressed file is re-read, but an unchanged one is not counted twice.
    assert!(!state.scan_all_full(&[], &[], &[], &[], &[], std::slice::from_ref(&dsh_home), &[], now_ts));
}


#[test]
fn launcher_metadata_reads_mira_t3code_and_orca() {
    let dir = tempfile_dir();
    let home = dir.join("home");
    let roaming = dir.join("roaming");

    write_file(&home.join(".mirasim/chat/assistants.json"), &[
        r#"{"assistants":[{"id":"bot-a","name":"工具助手"}]}"#.to_string(),
    ]);
    write_file(&home.join(".mirasim/chat/assistants/sessions.json"), &[
        r#"{"sessions":{"kimi:mira-b":{"assistantId":"bot-a"}}}"#.to_string(),
    ]);
    let mira_record = home.join(".mirasim/sessions/kimi/mira-a/record.json");
    std::fs::create_dir_all(mira_record.parent().unwrap()).unwrap();
    std::fs::write(
        &mira_record,
        r#"{"nativeSessionId":"session_mira","workspacePath":"E:/Projects/MiraProject","workdir":"C:/Users/test/.mirasim/default-workspace"}"#,
    )
    .unwrap();
    let mira_bot = home.join(".mirasim/sessions/kimi/mira-b/record.json");
    std::fs::create_dir_all(mira_bot.parent().unwrap()).unwrap();
    std::fs::write(
        &mira_bot,
        r#"{"sessionId":"mira-b","nativeSessionId":"session_mira_bot","workdir":"C:/Users/test/.mirasim/assistants"}"#,
    )
    .unwrap();
    let agent_index = home.join(".mirasim/agent-homes/profile/session_index.jsonl");
    std::fs::create_dir_all(agent_index.parent().unwrap()).unwrap();
    std::fs::write(
        &agent_index,
        "{\"sessionId\":\"session_mira_live\",\"workDir\":\"E:/Projects/Env-Tools\"}\n",
    )
    .unwrap();

    let t3_path = home.join(".t3/userdata/statev2.sqlite");
    std::fs::create_dir_all(t3_path.parent().unwrap()).unwrap();
    let t3 = rusqlite::Connection::open(&t3_path).unwrap();
    t3.execute_batch(
        "CREATE TABLE orchestration_v2_projection_provider_threads (thread_id TEXT, payload_json TEXT);
         CREATE TABLE orchestration_v2_projection_provider_sessions (provider_session_id TEXT, payload_json TEXT);
         CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, title TEXT);
         CREATE TABLE projection_threads (thread_id TEXT, project_id TEXT, title TEXT, worktree_path TEXT);
         CREATE TABLE projection_thread_sessions (thread_id TEXT, provider_session_id TEXT, provider_thread_id TEXT);
         CREATE TABLE projection_projects (project_id TEXT, title TEXT, workspace_root TEXT);",
    )
    .unwrap();
    t3.execute(
        "INSERT INTO projection_projects VALUES ('p1', 'T3Project', 'E:/Projects/T3Project')",
        [],
    )
    .unwrap();
    t3.execute(
        "INSERT INTO orchestration_v2_projection_threads VALUES ('t3-1', 'p1', 'Session title'), ('t3-2', NULL, 'T3 Named')",
        [],
    )
    .unwrap();
    t3.execute(
        "INSERT INTO orchestration_v2_projection_provider_sessions VALUES ('ps1', '{\"cwd\":\"E:/Projects/T3Project\"}')",
        [],
    )
    .unwrap();
    t3.execute_batch(
        "INSERT INTO projection_threads VALUES ('t3-legacy', NULL, 'T3 Legacy', NULL);
         INSERT INTO projection_thread_sessions VALUES ('t3-legacy', 'resume-id', 'native-t3-id');",
    ).unwrap();
    t3.execute(
        "INSERT INTO orchestration_v2_projection_provider_threads VALUES
         ('t3-1', '{\"nativeThreadRef\":{\"nativeId\":\"session_t3\"},\"providerSessionId\":\"ps1\"}'),
         ('t3-2', '{\"nativeThreadRef\":{\"nativeId\":\"session_t3_named\"},\"providerSessionId\":\"missing\"}')",
        [],
    )
    .unwrap();

    let orca_path = roaming.join("orca/agent-session-domain.db");
    std::fs::create_dir_all(orca_path.parent().unwrap()).unwrap();
    let orca = rusqlite::Connection::open(&orca_path).unwrap();
    orca.execute_batch(
        "CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL);",
    )
    .unwrap();
    orca.execute(
        "INSERT INTO agent_session_records VALUES
         ('a', '{\"conversationName\":\"Tidy-up\",\"location\":{\"workspaceId\":\"workspace::E:/Projects/OrcaProject\"},\"providerHandleChain\":[{\"handle\":{\"nativeId\":\"session_orca\"}}]}'),
         ('b', '{\"conversationName\":\"Home\",\"location\":{\"workspaceId\":\"folder:home\"},\"providerHandleChain\":[{\"handle\":{\"nativeId\":\"session_orca_home\"}}]}')",
        [],
    )
    .unwrap();

    let sessions = crate::analytics::launchers::load_from_roots(&home, &roaming);
    assert_eq!(sessions.dirs["session_mira"], "E:/Projects/MiraProject");
    assert_eq!(sessions.dirs["session_mira_live"], "E:/Projects/Env-Tools");
    assert!(!sessions.dirs.contains_key("session_mira_bot"));
    assert_eq!(sessions.labels["session_mira_bot"], "工具助手");
    assert_eq!(sessions.dirs["session_t3"], "E:/Projects/T3Project");
    assert_eq!(sessions.labels["session_t3_named"], "T3 Named");
    assert_eq!(sessions.labels["native-t3-id"], "T3 Legacy");
    assert_eq!(sessions.dirs["session_orca"], "E:/Projects/OrcaProject");
    assert_eq!(sessions.labels["session_orca_home"], "Home");
}

#[test]
fn launcher_metadata_names_live_rates_and_backfills_history() {
    let dir = tempfile_dir();
    let kimi_home = dir.join("kimi");
    let now = chrono::Local.with_ymd_and_hms(2026, 12, 16, 12, 0, 0).unwrap();
    for (sid, offset) in [("session_project", 120), ("session_bot", 60), ("session_assistants", 30)] {
        let wire = kimi_home.join("sessions").join(sid).join("agents/main/wire.jsonl");
        write_file(&wire, &[kimi_line(now.timestamp() - offset, "kimi-code/k3", 100, 20, 0, 0)]);
    }
    std::fs::write(
        kimi_home.join("session_index.jsonl"),
        "{\"sessionId\":\"session_assistants\",\"workDir\":\"C:/Users/test/.mirasim/assistants\"}\n",
    )
    .unwrap();

    let mut state = AnalyticsState::default();
    state.scan(&[kimi_home.clone()], &[], &[], now.timestamp());
    let before = state.aggregate(1, "all", now);
    assert!(before["kpi"]["rate"]["latest_sessions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["session_id"] != "session_assistants")
        .all(|row| row["project"] == "(unknown)"));

    state.set_launcher_sessions(crate::analytics::LauncherSessions {
        dirs: std::collections::HashMap::from([
            ("session_project".into(), "E:/Projects/Env-Tools".into()),
        ]),
        labels: std::collections::HashMap::from([
            ("session_project".into(), "Mira".into()),
            ("session_bot".into(), "Mira".into()),
        ]),
    });
    state.scan(&[kimi_home], &[], &[], now.timestamp());

    let after = state.aggregate(1, "all", now);
    let latest = after["kpi"]["rate"]["latest_sessions"].as_array().unwrap();
    let project = latest.iter().find(|row| row["session_id"] == "session_project").unwrap();
    let bot = latest.iter().find(|row| row["session_id"] == "session_bot").unwrap();
    assert_eq!(project["project"], "Env-Tools");
    let session_rows = after["sessions"].as_array().unwrap();
    assert_eq!(session_rows.iter().find(|row| row["session_id"] == "session_project").unwrap()["work_dir"], "E:/Projects/Env-Tools");
    assert_eq!(bot["project"], "Mira");
    let assistants = latest.iter().find(|row| row["session_id"] == "session_assistants").unwrap();
    assert_eq!(assistants["project"], "Mira");

    let period = crate::analytics::Period { start: None, end: now.date_naive() };
    let params = std::collections::HashMap::from([("page".into(), "1".into())]);
    let page = crate::analytics::Page::parse(&params).unwrap();
    let history = state.history_report(period, Some(&page), "all", now, "monday");
    let rows = history["sessions"].as_array().unwrap();
    assert_eq!(rows.iter().find(|row| row["session_id"] == "session_project").unwrap()["project"], "Env-Tools");
    assert_eq!(rows.iter().find(|row| row["session_id"] == "session_bot").unwrap()["project"], "Mira");
    assert_eq!(rows.iter().find(|row| row["session_id"] == "session_assistants").unwrap()["project"], "Mira");
}

#[test]
fn pi_sessions_keep_native_id_project_and_tokens_in_both_scans() {
    let dir = tempfile_dir();
    let root = dir.join("pi-sessions");
    let now = chrono::Local.with_ymd_and_hms(2026, 12, 16, 12, 0, 0).unwrap();
    let when = (now - chrono::TimeDelta::seconds(10)).to_rfc3339();
    let header = serde_json::json!({"type":"session","version":3,"id":"my-pi-session","cwd":"E:/Projects/PiProject","timestamp":when});
    let request = serde_json::json!({
        "type":"message","timestamp":when,
        "message":{"role":"assistant","provider":"anthropic","model":"claude-sonnet",
            "usage":{"input":100,"output":25,"cacheRead":15,"cacheWrite":5,"reasoning":9}}
    });
    let failed = serde_json::json!({
        "type":"message","timestamp":when,"message":{"role":"assistant","stopReason":"error","usage":{"input":0,"output":0}}
    });
    write_file(&root.join("--project--/custom-filename.jsonl"), &[header.to_string(), request.to_string(), failed.to_string()]);
    let mut history = AnalyticsState::default();
    history.scan_all_full(&[], &[], &[], &[], &[], &[], std::slice::from_ref(&root), now.timestamp());
    let mut live = AnalyticsState::default();
    live.scan_live_full(&[], &[], &[], &[], &[], &[], std::slice::from_ref(&root), now.timestamp());
    for engine in [&history, &live] {
        let report = engine.aggregate(1, "pi", now);
        let sessions = report["sessions"].as_array().unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0]["agent"], "pi");
        assert_eq!(sessions[0]["session_id"], "my-pi-session");
        assert_eq!(sessions[0]["project"], "PiProject");
        assert_eq!(sessions[0]["requests"], 1);
        assert_eq!(sessions[0]["output"], 25);
        assert_eq!(report["kpi"]["rate"]["latest_sessions"][0]["cli"], "pi");
    }
}

#[test]
fn full_native_ids_and_launcher_metadata_are_scoped_by_client_and_home() {
    use std::collections::{HashMap, HashSet};
    let dir = tempfile_dir();
    let now = chrono::Local::now();
    let iso = omp_iso(now, 10, 0);
    let first = "01a12345-0011-7411-abcd-999999999999";
    let other = "01a12345-0022-7411-abcd-999999999999";
    let homes = [dir.join("local"), dir.join("wsl-test")];
    let mut codex = Vec::new();
    for (i, home) in homes.iter().enumerate() {
        let root = home.join(".codex");
        let manifest = serde_json::json!({"nativeSessionId":first, "workspacePath":format!("/mnt/projects/P{i}")});
        write_file(&home.join(".mirasim/sessions/codex/one/record.json"), &[manifest.to_string()]);
        write_file(&root.join("sessions/rollout-test.jsonl"), &[
            cx_line(&iso, "session_meta", &format!(r#"{{"session_id":"{first}","cwd":"/home/u/.mirasim/default-workspace"}}"#)),
            cx_token_count(&iso, 20)
        ]);
        codex.push(root);
    }
    let named = homes[1].join(".config/ai-usage-monitor/codex-accounts/work");
    write_file(&named.join(format!("sessions/rollout-2026-10-15T11-02-07-{first}.jsonl")), &[cx_token_count(&iso, 30)]);
    write_file(&named.join(format!("sessions/rollout-2026-10-15T11-02-07-{other}.jsonl")), &[cx_token_count(&iso, 40)]);
    std::fs::create_dir_all(homes[1].join(".config/ai-usage-monitor/codex-accounts/_default-original")).unwrap();
    let discovered = crate::named_agent_dirs(&homes[1], "codex", &mut 0);
    assert_eq!(discovered, [named]);
    codex.extend(discovered);
    let mut engine = AnalyticsState::default();
    engine.set_launcher_homes(&homes);
    engine.scan(&[], &codex, &[], now.timestamp());
    let cache = dir.join("cache.json");
    engine.save_cache(&cache);
    let mut resumed = AnalyticsState::default();
    resumed.set_launcher_homes(&homes);
    resumed.hydrate_once(&cache);
    let mut wire = std::fs::OpenOptions::new().append(true).open(codex[0].join("sessions/rollout-test.jsonl")).unwrap();
    std::io::Write::write_all(&mut wire, format!("{}\n", cx_token_count(&iso, 1)).as_bytes()).unwrap();
    resumed.scan(&[], &codex, &[], now.timestamp());
    let page = crate::analytics::Page::parse(&HashMap::from([("page".into(), "1".into())])).unwrap();
    let period = crate::analytics::Period { start: None, end: now.date_naive() };
    for result in [resumed.aggregate(1, "all", now), resumed.history_report(period, Some(&page), "all", now, "monday")] {
        let rows = result["sessions"].as_array().unwrap();
        assert_eq!(rows.len(), 4);
        assert_eq!(rows.iter().map(|r| r["session_key"].as_str().unwrap()).collect::<HashSet<_>>().len(), 4);
        assert_eq!(rows.iter().filter(|r| r["session_id"] == first).count(), 3);
        assert_eq!(rows.iter().find(|r| r["session_id"] == other).unwrap()["project"], "(unknown)");
        assert!(rows.iter().any(|r| r["project"] == "P0" && r["requests"] == 2));
        assert_eq!(rows.iter().filter(|r| r["project"] == "P1").count(), 2);
    }
}

#[test]
fn kimi_indexes_cannot_overwrite_the_same_session_in_another_account() {
    let dir = tempfile_dir();
    let homes = [dir.join("personal"), dir.join("work")];
    let now = chrono::Local::now();
    for (i, home) in homes.iter().enumerate() {
        write_file(&home.join("session_index.jsonl"), &[format!(r#"{{"sessionId":"session_shared","workDir":"/data/Repo{i}"}}"#)]);
        for agent in ["main", "helper"] {
            write_file(&home.join(format!("sessions/session_shared/agents/{agent}/wire.jsonl")), &[
                kimi_line(now.timestamp() - 5, "kimi", 1, 2, 0, 0)
            ]);
        }
    }
    let mut state = AnalyticsState::default();
    state.scan(&homes, &[], &[], now.timestamp());
    let result = state.aggregate(1, "kimi", now);
    let rows = result["sessions"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().all(|r| r["total"] == 6));
    assert_ne!(rows[0]["project"], rows[1]["project"]);
}

#[test]
fn pi_uses_only_per_request_account_evidence_and_keeps_unassigned_activity() {
    use std::io::Write;
    let dir = tempfile_dir();
    let root = dir.join(".pi/agent/sessions");
    let log = root.join("repo/turns.jsonl");
    let now = chrono::Local::now().timestamp();
    let request = |provider: &str, role: &str, id: Option<&str>, count: u32, stop: &str| {
        serde_json::json!({
            "type":"message","timestamp":(now-5)*1000,
            "message":{"role":role,"provider":provider,"accountId":id,"stopReason":stop,
                       "model":"example","usage":{"input":count,"output":0}}
        })
    };
    let mut conflict = request("openai-codex", "assistant", Some("work"), 11, "stop");
    conflict["account_id"] = serde_json::json!("personal");
    write_file(&log, &[
        r#"{"type":"session","id":"pi-native","cwd":"/tmp/repo"}"#.into(),
        request("openai-codex", "assistant", Some("work"), 10, "toolUse").to_string(),
        request("openai-codex", "assistant", None, 20, "stop").to_string(),
        request("openai-codex", "assistant", Some("personal"), 40, "pending").to_string(),
        request("openai-codex", "assistant", Some("personal"), 0, "error").to_string(),
        request("kimi-code", "toolResult", Some("work"), 5, "stop").to_string(),
        request("openai-codex", "assistant", Some("x@example.net"), 7, "aborted").to_string(),
        conflict.to_string()
    ]);
    let scan = |s: &mut AnalyticsState| {
        s.scan_all_full(&[], &[], &[], &[], &[], &[], std::slice::from_ref(&root), now)
    };
    let tokens = |s: &AnalyticsState, id| s.rolling_quota_tokens_for_account("codex", now-60, now, id);
    let mut engine = AnalyticsState::default();
    assert!(scan(&mut engine));
    assert_eq!(tokens(&engine, "default"), 0);
    assert_eq!(tokens(&engine, "work"), 10);
    assert_eq!(tokens(&engine, ""), 48);
    assert_eq!(engine.unassigned_tokens("codex", now - 60, now), 38);
    assert_eq!(engine.rolling_quota_tokens_for_account("kimi", now-60, now, "work"), 5);
    let mut writer = std::fs::OpenOptions::new().append(true).open(&log).unwrap();
    let next = request("openai-codex", "assistant", Some("personal"), 30, "stop").to_string();
    writer.write_all(&next.as_bytes()[..20]).unwrap();
    scan(&mut engine);
    assert_eq!(tokens(&engine, "personal"), 0);
    writeln!(writer, "{}", &next[20..]).unwrap();
    assert!(scan(&mut engine));
    assert!(!scan(&mut engine));
    let cache = dir.join("scan.json");
    engine.save_cache(&cache);
    assert!(!std::fs::read_to_string(&cache).unwrap().contains("example.net"));
    let mut resumed = AnalyticsState::default();
    resumed.hydrate_once(&cache);
    let mut fresh = AnalyticsState::default();
    for state in [&mut resumed, &mut fresh] {
        scan(state);
        assert_eq!(tokens(state, "personal"), 30);
        assert_eq!(tokens(state, "work"), 10);
        assert_eq!(tokens(state, ""), 78);
        assert!(state.files.values().flat_map(|f| &f.records).all(|r| r.sid == "pi-native"));
    }
}

#[test]
fn large_live_session_keeps_recent_turns_before_the_last_four_megabytes() {
    let dir = tempfile_dir();
    let root = dir.join("custom-pi");
    let now = chrono::Local::now().timestamp();
    let turn = serde_json::json!({
        "type":"usage","timestamp":now-10,"provider":"kimi-code","model":"k3",
        "account_id":"owner","usage":{"input":7,"cacheRead":3}
    }).to_string();
    write_file(&root.join("log.jsonl"), &[
        r#"{"type":"session","id":"big","cwd":"/tmp/large"}"#.into(),
        turn.clone(),
        format!(r#"{{"type":"annotation","value":"{}"}}"#, "a".repeat(4 * 1024 * 1024 + 128)),
        turn
    ]);
    let mut live = AnalyticsState::default();
    live.scan_live_full(&[], &[], &[], &[], &[], &[], &[root], now);
    assert_eq!(live.rolling_quota_tokens_for_account("kimi", now-60, now, "owner"), 20);
}

#[test]
fn same_size_rewrite_and_regrowth_replay_the_log_and_the_daily_index() {
    let root = tempfile_dir().join(".kimi-code");
    let log = root.join("sessions/session_a/wire.jsonl");
    let now = chrono::Local::now();
    let msg = |n| kimi_line(now.timestamp()-5, "kimi", n, 0, 0, 0);
    let scan = |s: &mut AnalyticsState| s.scan(std::slice::from_ref(&root), &[], &[], now.timestamp());
    let mut state = AnalyticsState::default();
    write_file(&log, &[msg(111)]);
    assert!(scan(&mut state));
    let before = log.metadata().unwrap();
    write_file(&log, &[msg(222)]);
    std::fs::File::options().write(true).open(&log).unwrap().set_modified(
        before.modified().unwrap() + std::time::Duration::from_secs(1)
    ).unwrap();
    assert_eq!(log.metadata().unwrap().len(), before.len());
    assert!(scan(&mut state));
    assert_eq!(state.rolling_quota_tokens("kimi", now.timestamp()-10), 222);
    write_file(&log, &[msg(333), msg(444)]);
    assert!(scan(&mut state));
    assert_eq!(state.rolling_quota_tokens("kimi", now.timestamp()-10), 777);
    let page = crate::analytics::Page::parse(&std::collections::HashMap::from([("page".into(), "1".into())])).unwrap();
    let period = crate::analytics::Period { start: None, end: now.date_naive() };
    assert_eq!(state.history_report(period, Some(&page), "all", now, "monday")["session_total"], 777);
    assert!(!scan(&mut state));
}

#[test]
fn missing_optional_root_is_ok_but_unreadable_sources_mark_partial_and_recover() {
    let root = tempfile_dir().join(".kimi-code");
    let mut state = AnalyticsState::default();
    let scan = |s: &mut AnalyticsState| s.scan(std::slice::from_ref(&root), &[], &[], 1_789_000_000);
    scan(&mut state);
    assert!(state.failed_sources.is_empty());
    write_file(&root.join("sessions"), &["not a directory".into()]);
    scan(&mut state);
    assert_eq!(state.failed_sources.len(), 1);
    std::fs::rename(root.join("sessions"), root.join("bad-source.txt")).unwrap();
    write_file(&root.join("sessions/session_a/wire.jsonl"), &[kimi_line(1_789_000_000, "kimi", 100, 0, 0, 0)]);
    scan(&mut state);
    assert!(state.failed_sources.is_empty());
    assert_eq!(state.rolling_quota_tokens("kimi", 1_788_000_000), 100);
}
