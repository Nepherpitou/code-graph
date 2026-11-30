use std::collections::HashMap;
use std::time::Duration;

use futures::stream::{self, StreamExt};

use crate::lsp::{Location, LspClient, LspPosition};
use crate::progress::Reporter;
use crate::source::ast::result_used_at;

use super::Builder;
use crate::graph::model::{CallSite, EdgeKind};

type ConstantSite = (String, String, LspPosition);
type ReferenceBatch = Vec<(String, std::result::Result<Vec<Location>, String>)>;

/// Fetch references for every target. The Rust server can answer an empty set
/// right after the document set changes, so one delayed retry is shared by both
/// callers instead of being copied into each crawl.
async fn gather_references(
    client: &LspClient,
    targets: Vec<ConstantSite>,
    is_rust: bool,
) -> ReferenceBatch {
    stream::iter(targets.into_iter().map(|(id, uri, position)| async move {
        let mut result = client
            .references(&uri, position, false)
            .await
            .map_err(|error| error.to_string());
        if is_rust && result.as_ref().map(|refs| refs.is_empty()).unwrap_or(false) {
            tokio::time::sleep(Duration::from_millis(300)).await;
            result = client
                .references(&uri, position, false)
                .await
                .map_err(|error| error.to_string());
        }
        (id, result)
    }))
    .buffer_unordered(6)
    .collect()
    .await
}

impl Builder {
    fn data_constants(&self) -> Vec<ConstantSite> {
        self.order
            .iter()
            .filter_map(|id| {
                self.records.get(id).and_then(|record| {
                    if record.node.kind.is_data() && !record.node.external {
                        Some((id.clone(), record.uri.clone(), record.selection.start))
                    } else {
                        None
                    }
                })
            })
            .collect()
    }

    fn constant_declaration(&self, constant_id: &str, rel: &str, location: &Location) -> bool {
        let declaration = self
            .records
            .get(constant_id)
            .map(|record| record.selection.start)
            .unwrap_or_default();
        let declaration_rel = self
            .records
            .get(constant_id)
            .map(|record| record.rel.as_str())
            .unwrap_or("");
        let start = location.range.start;
        rel == declaration_rel
            && start.line == declaration.line
            && start.character == declaration.character
    }

    fn attach_constant_reference(
        &mut self,
        constant_id: &str,
        rel: &str,
        location: &Location,
    ) {
        let site = CallSite {
            file: rel.to_string(),
            line: location.range.start.line + 1,
            character: location.range.start.character,
            result_used: None,
        };
        if let Some(caller) = self.caller_in_file(rel, location.range.start) {
            self.add_edge(&caller, constant_id, site, EdgeKind::Data, false, false);
        } else if let Some(record) = self.records.get_mut(constant_id) {
            record.node.metrics.module_refs += 1;
        }
    }

    fn apply_constant_result(
        &mut self,
        constant_id: &str,
        result: std::result::Result<Vec<Location>, String>,
    ) {
        match result {
            Ok(locations) => {
                for location in locations {
                    let Some(rel) = self.to_relative(&location.uri) else {
                        continue;
                    };
                    if self.constant_declaration(constant_id, &rel, &location) {
                        continue;
                    }
                    self.attach_constant_reference(constant_id, &rel, &location);
                }
            }
            Err(error) => self
                .warnings
                .push(format!("references failed for {constant_id}: {error}")),
        }
    }

    pub(crate) async fn crawl_constants(
        &mut self,
        client: &LspClient,
        max_constants: usize,
        is_rust: bool,
        reporter: &Reporter,
    ) {
        let constants = self.data_constants();
        let (total_constants, constants) = bounded_constants(constants, max_constants);
        self.constants_crawled = constants.len();
        if constants.len() < total_constants {
            self.warnings.push(format!(
                "constant reference crawl limited to {} of {total_constants} constants (use --max-constants)",
                constants.len()
            ));
        }
        reporter.emit(
            "references",
            format!("collecting references for {} constants", constants.len()),
        );
        let references = gather_references(client, constants, is_rust).await;

        for (constant_id, result) in references {
            self.apply_constant_result(&constant_id, result);
        }
    }

    fn call_in_counts(&self) -> HashMap<String, u32> {
        let mut incoming: HashMap<String, u32> = HashMap::new();
        for edge in self.edges.values() {
            if edge.kind == EdgeKind::Call && !edge.external {
                *incoming.entry(edge.target.clone()).or_default() += 1;
            }
        }
        incoming
    }

    fn fallback_candidates(&self, incoming: &HashMap<String, u32>) -> Vec<ConstantSite> {
        self.order
            .iter()
            .filter_map(|id| {
                self.records.get(id).and_then(|record| {
                    if record.node.kind.is_callable()
                        && !record.node.external
                        && incoming.get(id).copied().unwrap_or(0) == 0
                    {
                        Some((id.clone(), record.uri.clone(), record.selection.start))
                    } else {
                        None
                    }
                })
            })
            .collect()
    }

    fn fallback_site(&self, rel: &str, location: &Location) -> CallSite {
        let used = self.sources.get(rel).and_then(|source| {
            source.tree.as_ref().and_then(|tree| {
                result_used_at(tree, &source.text, self.adapter, location.range.start)
            })
        });
        CallSite {
            file: rel.to_string(),
            line: location.range.start.line + 1,
            character: location.range.start.character,
            result_used: used,
        }
    }

    fn attach_reference(
        &mut self,
        candidate_id: &str,
        rel: &str,
        start: LspPosition,
        site: CallSite,
    ) {
        match self.caller_in_file(rel, start) {
            Some(caller) if caller != candidate_id => {
                self.add_edge(&caller, candidate_id, site, EdgeKind::Call, false, true);
            }
            Some(_) => {}
            None => {
                if let Some(record) = self.records.get_mut(candidate_id) {
                    record.node.metrics.module_refs += 1;
                }
            }
        }
    }

    fn apply_fallback_result(
        &mut self,
        candidate_id: &str,
        result: std::result::Result<Vec<Location>, String>,
    ) {
        match result {
            Ok(locations) => {
                for location in locations {
                    let Some(rel) = self.to_relative(&location.uri) else {
                        continue;
                    };
                    let site = self.fallback_site(&rel, &location);
                    self.attach_reference(candidate_id, &rel, location.range.start, site);
                }
            }
            Err(error) => self.warnings.push(format!(
                "references fallback failed for {candidate_id}: {error}"
            )),
        }
    }

    pub(crate) async fn fallback_references(
        &mut self,
        client: &LspClient,
        is_rust: bool,
        reporter: &Reporter,
    ) {
        let incoming = self.call_in_counts();
        let candidates = self.fallback_candidates(&incoming);
        if candidates.is_empty() {
            return;
        }
        reporter.emit(
            "references",
            format!(
                "reference fallback for {} functions with no callers",
                candidates.len()
            ),
        );
        let references = gather_references(client, candidates, is_rust).await;

        for (candidate_id, result) in references {
            self.apply_fallback_result(&candidate_id, result);
        }
    }
}

/// Deterministic slice of the constants whose references get crawled.
///
/// The language server reports symbols in its own order, so a plain cap would
/// crawl a different subset whenever the document changes. Sorting by location
/// first makes the cap keep the same constants across runs.
fn bounded_constants(
    mut constants: Vec<ConstantSite>,
    max_constants: usize,
) -> (usize, Vec<ConstantSite>) {
    let total = constants.len();
    constants.sort_by(|left, right| {
        left.1
            .cmp(&right.1)
            .then(left.2.line.cmp(&right.2.line))
            .then(left.2.character.cmp(&right.2.character))
            .then(left.0.cmp(&right.0))
    });
    constants.truncate(max_constants);
    (total, constants)
}

#[cfg(test)]
mod tests {
    use super::{bounded_constants, ConstantSite};
    use crate::lsp::LspPosition;

    fn site(id: &str, uri: &str, line: u32) -> ConstantSite {
        (
            id.to_string(),
            uri.to_string(),
            LspPosition { line, character: 0 },
        )
    }

    #[test]
    fn the_cap_keeps_the_same_constants_whatever_the_report_order() {
        let early = site("a", "file:///a.ts", 5);
        let first = site("b", "file:///a.ts", 1);
        let last = site("c", "file:///b.ts", 1);
        let forward = vec![early.clone(), first.clone(), last.clone()];
        let backward = vec![last, first.clone(), early.clone()];

        let (total_forward, kept_forward) = bounded_constants(forward.clone(), 2);
        let (total_backward, kept_backward) = bounded_constants(backward, 2);

        assert_eq!(total_forward, 3);
        assert_eq!(total_backward, 3);
        assert_eq!(kept_forward, kept_backward);
        assert_eq!(kept_forward, vec![first, early]);
    }
}
