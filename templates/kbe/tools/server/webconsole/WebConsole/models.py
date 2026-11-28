# -*- coding: utf-8 -*-

from django.db import models

class AuthUser( models.Model ):
	"""
	User permission table
	
CREATE TABLE `User` (
  `id` int(11) unsigned NOT NULL AUTO_INCREMENT,
  `name` varchar(128) NOT NULL COMMENT 'account',
  `user_name` varchar(128) NOT NULL COMMENT 'display name',
  `password` varchar(128) NOT NULL COMMENT 'password',
  `sys_user` varchar(128) NOT NULL COMMENT 'system account',
  `sys_uid` int(10) NOT NULL COMMENT 'system account id',
  PRIMARY KEY (`id`),
  UNIQUE KEY `name` (`name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8
	"""
	id						= models.AutoField(primary_key = True)
	name					= models.CharField(max_length = 128, default = "", help_text = "账号", db_index = True, unique = True)
	show_name				= models.CharField(max_length = 128, default = "", help_text = "显示名")
	password				= models.CharField(max_length = 128, default = "", help_text = "密码")
	sys_user				= models.CharField(max_length = 128, default = "", help_text = "系统账号")
	sys_uid					= models.IntegerField(default = 0, help_text = "系统账号ID")
	kbe_root				= models.CharField(max_length = 256, default = "", help_text = "kbe_root")
	kbe_res_path			= models.CharField(max_length = 256, default = "", help_text = "kbe_res_path")
	kbe_bin_path			= models.CharField(max_length = 256, default = "", help_text = "kbe_bin_path")

class ServerLayout( models.Model ):
	"""
	Server runtime config table
	"""
	id			= models.AutoField(primary_key = True)
	name		= models.CharField(max_length = 128, default = "", help_text = "名称", db_index = True, unique = True)
	sys_user	= models.CharField(max_length = 128, default = "", help_text = "系统账号")
	config		= models.TextField(max_length = 32768, default = "", help_text = "配置(JSON)")
