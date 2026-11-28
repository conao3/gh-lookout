use crate::config::{Hook, HookEvent};
use crate::store::RunRecord;

/// Values a hook command can use as `{name}` and as `LOOKOUT_<NAME>`.
pub fn vars(event: HookEvent, run: &RunRecord, conclusion: &str) -> Vec<(&'static str, String)> {
    vec![
        ("event", event.as_str().to_string()),
        ("repo", run.repo.clone()),
        ("sha", run.head_sha.clone()),
        ("sha_short", run.head_sha.chars().take(7).collect()),
        ("branch", run.head_branch.clone()),
        ("workflow", run.workflow.clone()),
        ("conclusion", conclusion.to_string()),
        ("url", run.html_url.clone()),
    ]
}

/// Replace each `{name}` with its value; unknown names stay as written.
pub fn render(template: &str, vars: &[(&str, String)]) -> String {
    let mut out = template.to_string();
    for (name, value) in vars {
        out = out.replace(&format!("{{{name}}}"), value);
    }
    out
}

/// Run a hook without a shell, and log its failure.
pub fn spawn(hook: &Hook, event: HookEvent, run: &RunRecord, conclusion: &str) {
    let vars = vars(event, run, conclusion);
    let argv: Vec<String> = hook.run.iter().map(|arg| render(arg, &vars)).collect();
    let Some((program, args)) = argv.split_first() else {
        return;
    };
    let mut command = tokio::process::Command::new(program);
    command.args(args).kill_on_drop(false);
    for (name, value) in &vars {
        command.env(format!("LOOKOUT_{}", name.to_uppercase()), value);
    }
    let label = argv.join(" ");
    tokio::spawn(async move {
        match command.status().await {
            Ok(status) if status.success() => tracing::info!(command = %label, "hook ran"),
            Ok(status) => tracing::warn!(command = %label, %status, "hook failed"),
            Err(err) => tracing::warn!(command = %label, "hook could not start: {err}"),
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_known_names_and_keeps_others() {
        let vars = vec![
            ("repo", "conao3/x".to_string()),
            ("sha_short", "0123456".to_string()),
        ];
        assert_eq!(
            render("{repo}@{sha_short} {other}", &vars),
            "conao3/x@0123456 {other}"
        );
    }
}
