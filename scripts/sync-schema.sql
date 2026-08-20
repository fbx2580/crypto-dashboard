-- research_mirror 建表 SQL（由 sync-to-mysql.js 生成）
-- 库：research_mirror  字符集：utf8mb4
-- 类型映射：SQLite TEXT→TEXT（键列用 VARCHAR(255)）、INTEGER→BIGINT、REAL→DOUBLE
-- 关键：liquidity / sqrt_price 用 TEXT 原样保存，严禁转数值（防精度丢失）
-- 注意：本文件由脚本自动生成，请勿手改；改表请在 sync-to-mysql.js 的 TABLES 里改。

CREATE TABLE IF NOT EXISTS `id_mapping` (
  `canonical_0x` VARCHAR(255) NOT NULL,
  `gecko_id` TEXT,
  `native_id` TEXT,
  `dex` TEXT,
  `network` TEXT,
  `created_at` BIGINT,
  PRIMARY KEY (`canonical_0x`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `price_minute` (
  `pool_id` VARCHAR(255) NOT NULL,
  `time` BIGINT NOT NULL,
  `close` DOUBLE,
  `high` DOUBLE,
  `low` DOUBLE,
  UNIQUE KEY `uq_pool_time` (`pool_id`, `time`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `token_price` (
  `token_address` VARCHAR(255) NOT NULL,
  `time` BIGINT NOT NULL,
  `price_usd` DOUBLE,
  UNIQUE KEY `uq_token_time` (`token_address`, `time`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `pool_universe` (
  `chain` VARCHAR(255) NOT NULL,
  `canonical_address` VARCHAR(255) NOT NULL,
  `protocol` TEXT,
  `fee_tier` TEXT,
  `token0` TEXT,
  `token1` TEXT,
  `token0_symbol` TEXT,
  `token1_symbol` TEXT,
  `token0_decimals` BIGINT,
  `token1_decimals` BIGINT,
  `volume_usd` DOUBLE,
  `fees_usd` DOUBLE,
  `tvl_usd` DOUBLE,
  `volume_token0` TEXT,
  `volume_token1` TEXT,
  `tvl_token0` TEXT,
  `tvl_token1` TEXT,
  `fees_token0` TEXT,
  `fees_token1` TEXT,
  `tx_count` BIGINT,
  `liquidity` TEXT,
  `sqrt_price` TEXT,
  `stage` BIGINT,
  `status` TEXT,
  `drop_reason` TEXT,
  `created_at_timestamp` BIGINT,
  `ingested_at` BIGINT,
  PRIMARY KEY (`chain`, `canonical_address`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `dataset_version` (
  `ds_id` VARCHAR(255) NOT NULL,
  `kind` TEXT,
  `db_path` TEXT,
  `table_name` TEXT,
  `pool_filter` TEXT,
  `min_ts` BIGINT,
  `max_ts` BIGINT,
  `row_count` BIGINT,
  `checksum` TEXT,
  `frozen_by` TEXT,
  `created_at` BIGINT,
  `notes` TEXT,
  PRIMARY KEY (`ds_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `lineage` (
  `lineage_id` BIGINT NOT NULL AUTO_INCREMENT,
  `ds_id` TEXT,
  `source_layer` TEXT,
  `source_table` TEXT,
  `source_field` TEXT,
  `transform` TEXT,
  `transform_ver` TEXT,
  `target_layer` TEXT,
  `target_table` TEXT,
  `target_field` TEXT,
  `created_at` BIGINT,
  PRIMARY KEY (`lineage_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `schema_version` (
  `schema_version_id` BIGINT NOT NULL AUTO_INCREMENT,
  `table_name` TEXT,
  `schema_ver` TEXT,
  `prev_ver` TEXT,
  `change_type` TEXT,
  `change_detail` TEXT,
  `ddl_snapshot` TEXT,
  `applied_at` BIGINT,
  `applied_by` TEXT,
  PRIMARY KEY (`schema_version_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `dq_check_result` (
  `dq_id` BIGINT NOT NULL AUTO_INCREMENT,
  `dq_run_id` TEXT,
  `ds_id` TEXT,
  `check_type` TEXT,
  `table_name` TEXT,
  `field_name` TEXT,
  `pool_id` TEXT,
  `metric_name` TEXT,
  `metric_value` DOUBLE,
  `threshold` DOUBLE,
  `status` TEXT,
  `checked_at` BIGINT,
  `notes` TEXT,
  PRIMARY KEY (`dq_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `token_meta` (
  `pool_id` VARCHAR(255) NOT NULL,
  `position` VARCHAR(255) NOT NULL,
  `token_address` VARCHAR(255) NOT NULL,
  `symbol` TEXT,
  `name` TEXT,
  `decimals` BIGINT,
  `network` TEXT,
  `dex` TEXT,
  `source` TEXT,
  `ingested_at` BIGINT,
  PRIMARY KEY (`pool_id`, `position`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `pool_axis` (
  `pool_id` VARCHAR(255) NOT NULL,
  `timeframe` VARCHAR(255) NOT NULL,
  `time` BIGINT NOT NULL,
  `open` DOUBLE,
  `high` DOUBLE,
  `low` DOUBLE,
  `close` DOUBLE,
  `volume_usd` DOUBLE,
  `tvl_usd` DOUBLE,
  `fees_usd` DOUBLE,
  `liquidity` TEXT,
  `sqrt_price` TEXT,
  `price` DOUBLE,
  UNIQUE KEY `uq_pool_tf_time` (`pool_id`, `timeframe`, `time`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
