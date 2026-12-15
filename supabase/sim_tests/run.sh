#!/bin/bash
cd "$(dirname "$0")"
P="psql -h /tmp -p 54329 -U postgres -v ON_ERROR_STOP=1 -q"
$P -c "drop database if exists sim" -c "create database sim" 2>&1 | grep -v NOTICE
P="$P -d sim"
$P -f stub.sql 2>&1 | grep -v "WARNING\|HINT"
$P -f ../../supabase_migration_delivery_v1.sql 2>&1 | grep -v NOTICE
$P -f ../../supabase_migration_delivery_v1_part2_payment_core.sql 2>&1 | grep -v NOTICE
[ -f extra.sql ] && $P -f extra.sql 2>&1 | grep -v NOTICE
psql -h /tmp -p 54329 -U postgres -d sim -q -P pager=off -f ${1:-tests.sql} 2>&1 | grep -v "^ mk\|^----\|^ *$\|^(1 row)" | cut -c1-170
