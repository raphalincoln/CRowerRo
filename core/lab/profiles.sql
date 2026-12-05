CREATE TABLE IF NOT EXISTS crowerro_map_presence (
    character_id INT UNSIGNED NOT NULL PRIMARY KEY,
    map_name VARCHAR(24) NOT NULL
);
CREATE OR REPLACE SQL SECURITY DEFINER VIEW crowerro_profile_characters AS
SELECT a.userid AS login_name, c.char_id, c.name, c.char_num + 1 AS slot, c.class AS class_id,
       c.base_level, c.job_level, c.hp, c.max_hp, c.sp, c.max_sp, c.zeny,
       c.last_map, c.last_x, c.last_y, c.online, p.map_name AS live_map
FROM `char` AS c
JOIN login AS a ON c.account_id = a.account_id
LEFT JOIN crowerro_map_presence AS p ON p.character_id = c.char_id AND c.online = 1
WHERE a.sex <> 'S' AND a.group_id = 0;
GRANT SELECT ON ragnarok.crowerro_profile_characters TO 'crowerro_reader'@'127.0.0.1';
