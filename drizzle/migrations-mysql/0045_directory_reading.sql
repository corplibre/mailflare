-- How a directory person's name is read (kana), for search and 五十音 order.
ALTER TABLE `directory_entries` ADD `reading` varchar(191) NOT NULL DEFAULT '';
