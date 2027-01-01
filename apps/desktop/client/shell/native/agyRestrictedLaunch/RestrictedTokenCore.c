#define UNICODE
#define _UNICODE
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <aclapi.h>

// App-owned Win32 mechanism. This is not a N-API ABI,
// a CLI policy gate, a path/ACL validator, or a general security sandbox.
// Caller owns all successful outputs and must fail closed on every FALSE.
// No credential API, account lookup, profile loading, global setting, or file IO.

static void *token_info(HANDLE token,TOKEN_INFORMATION_CLASS kind) {
  DWORD size=0;GetTokenInformation(token,kind,NULL,0,&size);
  if(!size)return NULL;
  void *p=HeapAlloc(GetProcessHeap(),0,size);if(!p){SetLastError(ERROR_NOT_ENOUGH_MEMORY);return NULL;}
  if(!GetTokenInformation(token,kind,p,size,&size)){DWORD error=GetLastError();HeapFree(GetProcessHeap(),0,p);SetLastError(error);return NULL;}
  return p;
}

static BOOL sid_in_disable_list(const SID_AND_ATTRIBUTES *list,DWORD count,PSID sid) {
  for(DWORD i=0;i<count;i++)if(EqualSid(list[i].Sid,sid))return TRUE;
  return FALSE;
}

static BOOL is_elevated_owner_group(PSID sid,DWORD attributes,PSID tokenOwner,PSID userSid,PSID adminSid,PSID localAdminSid) {
  if((attributes&SE_GROUP_LOGON_ID)==SE_GROUP_LOGON_ID||(attributes&SE_GROUP_INTEGRITY)||(attributes&SE_GROUP_INTEGRITY_ENABLED))return FALSE;
  if(tokenOwner&&!EqualSid(tokenOwner,userSid)&&EqualSid(sid,tokenOwner))return TRUE;
  if(attributes&SE_GROUP_OWNER)return TRUE;
  if(EqualSid(sid,adminSid)||EqualSid(sid,localAdminSid))return TRUE;
  return FALSE;
}

__declspec(dllexport) BOOL WINAPI ClosureCreateBoundaryToken(HANDLE source,HANDLE *result,DWORD *stage) {
  TOKEN_USER *user=NULL,*checked=NULL;TOKEN_OWNER *owner=NULL,*restrictedOwner=NULL,*checkedOwner=NULL;
  TOKEN_GROUPS *groups=NULL,*checkedGroups=NULL;SID_AND_ATTRIBUTES *disableSids=NULL;
  PACL dacl=NULL;HANDLE restricted=NULL;
  BOOL success=FALSE;DWORD error=ERROR_SUCCESS,disableCount=0;
  BYTE systemSid[SECURITY_MAX_SID_SIZE],adminSid[SECURITY_MAX_SID_SIZE],localAdminSid[SECURITY_MAX_SID_SIZE];
  DWORD systemSize=sizeof(systemSid),adminSize=sizeof(adminSid),localAdminSize=sizeof(localAdminSid);
  PSID logon=NULL;
  *result=NULL;*stage=1;user=(TOKEN_USER*)token_info(source,TokenUser);if(!user)goto finish;
  owner=(TOKEN_OWNER*)token_info(source,TokenOwner);if(!owner||!owner->Owner)goto finish;
  *stage=2;groups=(TOKEN_GROUPS*)token_info(source,TokenGroups);if(!groups)goto finish;
  for(DWORD i=0;i<groups->GroupCount;i++){DWORD a=groups->Groups[i].Attributes;if((a&SE_GROUP_LOGON_ID)==SE_GROUP_LOGON_ID&&(a&SE_GROUP_ENABLED)&&!(a&SE_GROUP_USE_FOR_DENY_ONLY)){if(logon){SetLastError(ERROR_INVALID_DATA);goto finish;}logon=groups->Groups[i].Sid;}}
  if(!logon){SetLastError(ERROR_NO_SUCH_LOGON_SESSION);goto finish;}
  if(!CreateWellKnownSid(WinBuiltinAdministratorsSid,NULL,adminSid,&adminSize)||!CreateWellKnownSid(WinLocalAccountAndAdministratorSid,NULL,localAdminSid,&localAdminSize))goto finish;
  disableSids=(SID_AND_ATTRIBUTES*)HeapAlloc(GetProcessHeap(),HEAP_ZERO_MEMORY,((SIZE_T)groups->GroupCount+1)*sizeof(SID_AND_ATTRIBUTES));
  if(!disableSids){SetLastError(ERROR_NOT_ENOUGH_MEMORY);goto finish;}
  disableSids[disableCount].Sid=user->User.Sid;disableSids[disableCount].Attributes=0;disableCount++;
  for(DWORD i=0;i<groups->GroupCount;i++){
    DWORD a=groups->Groups[i].Attributes;PSID sid=groups->Groups[i].Sid;
    if(!EqualSid(sid,logon)&&!(a&SE_GROUP_USE_FOR_DENY_ONLY)&&is_elevated_owner_group(sid,a,owner->Owner,user->User.Sid,adminSid,localAdminSid)&&!sid_in_disable_list(disableSids,disableCount,sid)){
      disableSids[disableCount].Sid=sid;disableSids[disableCount].Attributes=0;disableCount++;
    }
  }
  *stage=3;if(!CreateRestrictedToken(source,DISABLE_MAX_PRIVILEGE,disableCount,disableSids,0,NULL,0,NULL,&restricted))goto finish;
  restrictedOwner=(TOKEN_OWNER*)token_info(restricted,TokenOwner);if(!restrictedOwner||!restrictedOwner->Owner)goto finish;
  if(!EqualSid(restrictedOwner->Owner,user->User.Sid)){TOKEN_OWNER userOwner={user->User.Sid};if(!SetTokenInformation(restricted,TokenOwner,&userOwner,sizeof(userOwner)))goto finish;}
  *stage=4;if(!CreateWellKnownSid(WinLocalSystemSid,NULL,systemSid,&systemSize))goto finish;
  EXPLICIT_ACCESSW entries[3]={0};PSID sids[3]={systemSid,user->User.Sid,logon};
  for(int i=0;i<3;i++){entries[i].grfAccessPermissions=GENERIC_ALL;entries[i].grfAccessMode=SET_ACCESS;entries[i].grfInheritance=NO_INHERITANCE;entries[i].Trustee.TrusteeForm=TRUSTEE_IS_SID;entries[i].Trustee.TrusteeType=TRUSTEE_IS_UNKNOWN;entries[i].Trustee.ptstrName=(LPWSTR)sids[i];}
  *stage=5;error=SetEntriesInAclW(3,entries,NULL,&dacl);if(error!=ERROR_SUCCESS){SetLastError(error);goto finish;}
  TOKEN_DEFAULT_DACL value={dacl};*stage=6;if(!SetTokenInformation(restricted,TokenDefaultDacl,&value,sizeof(value)))goto finish;
  *stage=7;checked=(TOKEN_USER*)token_info(restricted,TokenUser);checkedOwner=(TOKEN_OWNER*)token_info(restricted,TokenOwner);checkedGroups=(TOKEN_GROUPS*)token_info(restricted,TokenGroups);
  if(!checked||!checkedOwner||!checkedOwner->Owner||!checkedGroups)goto finish;
  BOOL denyOnly=(checked->User.Attributes&SE_GROUP_USE_FOR_DENY_ONLY)!=0&&(checked->User.Attributes&SE_GROUP_ENABLED)==0&&EqualSid(checked->User.Sid,user->User.Sid)&&EqualSid(checkedOwner->Owner,user->User.Sid);
  for(DWORD i=0;denyOnly&&i<checkedGroups->GroupCount;i++){
    DWORD a=checkedGroups->Groups[i].Attributes;PSID sid=checkedGroups->Groups[i].Sid;
    if((is_elevated_owner_group(sid,a,owner->Owner,user->User.Sid,adminSid,localAdminSid)||sid_in_disable_list(disableSids,disableCount,sid))&&(!(a&SE_GROUP_USE_FOR_DENY_ONLY)||(a&SE_GROUP_ENABLED)))denyOnly=FALSE;
  }
  if(!denyOnly){SetLastError(ERROR_INVALID_TOKEN);goto finish;}
  *result=restricted;restricted=NULL;success=TRUE;*stage=0;
finish:
  error=success?ERROR_SUCCESS:GetLastError();if(dacl)LocalFree(dacl);if(disableSids)HeapFree(GetProcessHeap(),0,disableSids);if(checkedGroups)HeapFree(GetProcessHeap(),0,checkedGroups);if(checkedOwner)HeapFree(GetProcessHeap(),0,checkedOwner);if(checked)HeapFree(GetProcessHeap(),0,checked);if(restrictedOwner)HeapFree(GetProcessHeap(),0,restrictedOwner);if(owner)HeapFree(GetProcessHeap(),0,owner);if(user)HeapFree(GetProcessHeap(),0,user);if(groups)HeapFree(GetProcessHeap(),0,groups);if(restricted)CloseHandle(restricted);SetLastError(error);return success;
}

// Only stdin/stdout/stderr handles are inheritable. They must already be marked
// inheritable by the caller. The original source identity/lease/deadline policy
// remains the caller's responsibility. This returns a suspended child attached
// to an unnamed kill-on-close Job, never a running unguarded child.
__declspec(dllexport) BOOL WINAPI ClosureCreateSuspendedJobChild(HANDLE token,LPCWSTR executable,LPWSTR command,LPVOID environment,LPCWSTR cwd,HANDLE input,HANDLE output,HANDLE errors,PROCESS_INFORMATION *result,HANDLE *ownedJob,DWORD *stage) {
  HANDLE job=NULL;LPPROC_THREAD_ATTRIBUTE_LIST attributes=NULL;SIZE_T size=0;PROCESS_INFORMATION child={0};BOOL success=FALSE,assigned=FALSE,attributesReady=FALSE;DWORD error=0;
  ZeroMemory(result,sizeof(*result));*ownedJob=NULL;*stage=1;job=CreateJobObjectW(NULL,NULL);if(!job)goto finish;
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits={0};limits.BasicLimitInformation.LimitFlags=JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  *stage=2;if(!SetInformationJobObject(job,JobObjectExtendedLimitInformation,&limits,sizeof(limits)))goto finish;
  InitializeProcThreadAttributeList(NULL,1,0,&size);attributes=(LPPROC_THREAD_ATTRIBUTE_LIST)HeapAlloc(GetProcessHeap(),0,size);
  *stage=3;if(!attributes){SetLastError(ERROR_NOT_ENOUGH_MEMORY);goto finish;}if(!InitializeProcThreadAttributeList(attributes,1,0,&size))goto finish;attributesReady=TRUE;
  HANDLE allowed[3]={input,output,errors};*stage=4;if(!UpdateProcThreadAttribute(attributes,0,PROC_THREAD_ATTRIBUTE_HANDLE_LIST,allowed,sizeof(allowed),NULL,NULL))goto finish;
  STARTUPINFOEXW startup={0};startup.StartupInfo.cb=sizeof(startup);startup.StartupInfo.lpDesktop=L"winsta0\\default";startup.StartupInfo.dwFlags=STARTF_USESTDHANDLES|STARTF_USESHOWWINDOW;startup.StartupInfo.wShowWindow=SW_HIDE;startup.StartupInfo.hStdInput=input;startup.StartupInfo.hStdOutput=output;startup.StartupInfo.hStdError=errors;startup.lpAttributeList=attributes;
  *stage=5;if(!CreateProcessAsUserW(token,executable,command,NULL,NULL,TRUE,CREATE_SUSPENDED|CREATE_NO_WINDOW|CREATE_UNICODE_ENVIRONMENT|EXTENDED_STARTUPINFO_PRESENT,environment,cwd,&startup.StartupInfo,&child))goto finish;
  *stage=6;if(!AssignProcessToJobObject(job,child.hProcess))goto finish;assigned=TRUE;
  BOOL inJob=FALSE;*stage=7;if(!IsProcessInJob(child.hProcess,job,&inJob))goto finish;if(!inJob){SetLastError(ERROR_INVALID_DATA);goto finish;}
  *result=child;ZeroMemory(&child,sizeof(child));*ownedJob=job;job=NULL;*stage=0;success=TRUE;
finish:
  error=success?ERROR_SUCCESS:GetLastError();
  if(attributes){if(attributesReady)DeleteProcThreadAttributeList(attributes);HeapFree(GetProcessHeap(),0,attributes);}
  if(!success&&child.hProcess){if(assigned&&job){CloseHandle(job);job=NULL;}else TerminateProcess(child.hProcess,ERROR_PROCESS_ABORTED);WaitForSingleObject(child.hProcess,5000);CloseHandle(child.hThread);CloseHandle(child.hProcess);}
  if(job)CloseHandle(job);SetLastError(error);return success;
}
