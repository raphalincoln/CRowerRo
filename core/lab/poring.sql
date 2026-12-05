CREATE TABLE IF NOT EXISTS crowerro_poring_trial (
    id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
    account_id INT UNSIGNED NOT NULL DEFAULT 0,
    character_id INT UNSIGNED NOT NULL DEFAULT 0,
    expires_at BIGINT UNSIGNED NOT NULL DEFAULT 0
);
INSERT IGNORE INTO crowerro_poring_trial (id) VALUES (1);

DROP PROCEDURE IF EXISTS crowerro_request_poring;
DELIMITER //
CREATE PROCEDURE crowerro_request_poring()
SQL SECURITY DEFINER
BEGIN
    UPDATE crowerro_poring_trial AS trial
    JOIN login AS login_data ON login_data.userid = 'lab_teste'
    JOIN `char` AS player ON player.account_id = login_data.account_id
    SET trial.account_id = player.account_id,
        trial.character_id = player.char_id,
        trial.expires_at = UNIX_TIMESTAMP() + 4
    WHERE trial.id = 1 AND trial.expires_at <= UNIX_TIMESTAMP()
      AND player.char_num = 0 AND player.name = 'Aprendiz Lab'
      AND player.online = 1 AND player.last_map = 'prt_fild08';
    SELECT IF(ROW_COUNT() = 1, 'queued', 'unavailable');
END//
DELIMITER ;
GRANT EXECUTE ON PROCEDURE ragnarok.crowerro_request_poring TO 'crowerro_reader'@'127.0.0.1';
