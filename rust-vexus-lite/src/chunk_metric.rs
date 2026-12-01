use vcp_tdb_index::index::quiver::hyperbolic::warped_geometry::WarpedProfile;
use vcp_tdb_index::index::quiver::hyperbolic::WarpedFieldConfig;

pub(crate) fn configuration() -> WarpedFieldConfig {
    WarpedFieldConfig {
        profile: WarpedProfile::Softening { alpha: 0.15 },
        radius_max: 0.65,
        mean_subtract_beta: 0.7,
        throat_phi0: 1.5,
        angular_scale_kappa: 2.0,
        adaptive_compass: true,
        ..Default::default()
    }
}

pub(crate) fn norm(row: &[f32]) -> Result<f64, String> {
    let n = row.iter().map(|&v| (v as f64).powi(2)).sum::<f64>().sqrt();
    if row.iter().any(|v| !v.is_finite()) || !n.is_finite() || n <= 1e-12 {
        return Err("WARPED_CHUNK_INVALID_VECTOR".into());
    }
    Ok(n)
}

pub(crate) fn alignment(row: &[f32], mean: &[f64]) -> Result<f64, String> {
    if row.len() != mean.len() {
        return Err("WARPED_CHUNK_DIMENSION".into());
    }
    let n = norm(row)?;
    let mn = mean.iter().map(|v| v * v).sum::<f64>().sqrt();
    Ok(if mn > 1e-12 {
        row.iter().zip(mean).map(|(&v, &m)| v as f64 / n * m / mn)
            .sum::<f64>().abs().clamp(0.0, 1.0)
    } else {
        0.0
    })
}

pub(crate) fn quantile_knots(values: &[f64]) -> Vec<f64> {
    let mut sorted = values.to_vec();
    sorted.sort_by(f64::total_cmp);
    (0..64).map(|i| {
        let position = i as f64 * sorted.len().saturating_sub(1) as f64 / 63.0;
        let lo = position.floor() as usize;
        let hi = position.ceil() as usize;
        sorted[lo] + (sorted[hi] - sorted[lo]) * position.fract()
    }).collect()
}

/// Piecewise empirical CDF; tied values share the midpoint.
pub(crate) fn alignment_percentile(value: f64, knots: &[f64]) -> f64 {
    let lo = knots.partition_point(|&v| v < value);
    let hi = knots.partition_point(|&v| v <= value);
    if lo != hi { return (lo + hi - 1) as f64 / (2.0 * (knots.len() - 1) as f64); }
    if lo == 0 { return 0.0; }
    if lo == knots.len() { return 1.0; }
    ((lo - 1) as f64 + (value - knots[lo - 1]) / (knots[lo] - knots[lo - 1]))
        / (knots.len() - 1) as f64
}

pub(crate) fn quantile_radius(value: f64, knots: &[f64]) -> f32 {
    (0.35 + 0.30 * (1.0 - alignment_percentile(value, knots)).powf(1.10)) as f32
}

pub(crate) fn rerank_budget(limit: usize) -> usize {
    limit.saturating_mul(2).clamp(64, 256).max(limit)
}