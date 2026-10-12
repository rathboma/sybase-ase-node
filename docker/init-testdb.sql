-- Creates the integration-test database and a non-sa login.
-- Idempotent: safe to run on every container start.
use master
go
if not exists (select 1 from master..sysdevices where name = 'testdev')
  disk init name = 'testdev', physname = '/data/testdev.dat', size = '300M'
go
if db_id('ase_node_test') is null
  create database ase_node_test on testdev = '250M'
go
if not exists (select 1 from master..syslogins where name = 'ase_test')
  exec sp_addlogin 'ase_test', 'ase_test_pw1', 'ase_node_test'
go
use ase_node_test
go
if (select suser_name(suid) from master..sysdatabases where name = 'ase_node_test') != 'ase_test'
  exec sp_changedbowner 'ase_test', 'true'
go
use master
go
exec sp_dboption 'ase_node_test', 'select into/bulkcopy/pllsort', true
go
exec sp_dboption 'ase_node_test', 'ddl in tran', true
go
exec sp_dboption 'ase_node_test', 'trunc log on chkpt', true
go
use ase_node_test
go
checkpoint
go
select db_name() as db, suser_name(suid) as owner from master..sysdatabases where name = 'ase_node_test'
go
