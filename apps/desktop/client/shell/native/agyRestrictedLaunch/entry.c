#define UNICODE
#define _UNICODE
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <winternl.h>
#include <aclapi.h>
#include <sddl.h>
#include <stdio.h>
#include <stdint.h>
#include <wchar.h>
#include <bcrypt.h>

BOOL WINAPI ClosureCreateBoundaryToken(HANDLE,HANDLE*,DWORD*);
BOOL WINAPI ClosureCreateSuspendedJobChild(HANDLE,LPCWSTR,LPWSTR,LPVOID,LPCWSTR,HANDLE,HANDLE,HANDLE,PROCESS_INFORMATION*,HANDLE*,DWORD*);

/* App-owned launcher protocol 2. No OAuth, Credential Manager, networking,
 * debugger, vendor modification, shell execution or unrestricted child path.
 * Control and raw child stdio are separate. All input comes from the creating
 * main process over its fresh nonce-bound pipe, never from the vendor child. */
typedef struct { HANDLE handle; SE_OBJECT_TYPE type; LPWSTR path,oldText,newText; PSECURITY_DESCRIPTOR oldSd,newSd; BOOL changed; } ACL_LEASE;
static HANDLE control=NULL,parent=NULL; static volatile LONG resumeFlag=0,abortFlag=0,stopFlag=0;
static ULONGLONG deadline; static DWORD mainPid; static WCHAR *nonce,*root; static PSID userSid,ownerSid,logonSid;
static ACL_LEASE leases[5]; static DWORD leaseCount=0; static const char *phase="startup";
static ULONGLONG now_ms(void){FILETIME t;GetSystemTimeAsFileTime(&t);ULARGE_INTEGER n;n.LowPart=t.dwLowDateTime;n.HighPart=t.dwHighDateTime;return n.QuadPart/10000-11644473600000ULL;}
static BOOL live(void){if(InterlockedCompareExchange(&abortFlag,0,0)||(deadline&&now_ms()>=deadline)||WaitForSingleObject(parent,0)!=WAIT_TIMEOUT){SetLastError(ERROR_CANCELLED);return FALSE;}return TRUE;}
static BOOL read_exact(void *p,DWORD n){BYTE *b=p;while(n){DWORD got=0;if(!ReadFile(control,b,n,&got,NULL)||!got)return FALSE;b+=got;n-=got;}return TRUE;}
static BOOL send_text(const char *s){DWORD n=(DWORD)strlen(s),sent;return WriteFile(control,s,n,&sent,NULL)&&sent==n;}
static WCHAR *read_string(DWORD max){DWORD n;if(!read_exact(&n,4)||n>max)return NULL;WCHAR *s=HeapAlloc(GetProcessHeap(),HEAP_ZERO_MEMORY,((SIZE_T)n+1)*2);if(!s)return NULL;if(n&&!read_exact(s,n*2)){HeapFree(GetProcessHeap(),0,s);return NULL;}for(DWORD i=0;i<n;i++)if(!s[i]){HeapFree(GetProcessHeap(),0,s);return NULL;}return s;}
static void *info(HANDLE t,TOKEN_INFORMATION_CLASS kind){DWORD n=0;GetTokenInformation(t,kind,NULL,0,&n);void *p=HeapAlloc(GetProcessHeap(),0,n);if(!p)return NULL;if(!GetTokenInformation(t,kind,p,n,&n)){HeapFree(GetProcessHeap(),0,p);return NULL;}return p;}
static BOOL canonical(HANDLE h,LPCWSTR expected){WCHAR value[32768];DWORD n=GetFinalPathNameByHandleW(h,value,32768,FILE_NAME_NORMALIZED|VOLUME_NAME_DOS);return n&&n<32768&&!_wcsicmp(!wcsncmp(value,L"\\\\?\\",4)?value+4:value,expected);}
static BOOL regular_handle(HANDLE h,BOOL directory){BY_HANDLE_FILE_INFORMATION f;if(!GetFileInformationByHandle(h,&f))return FALSE;return !(f.dwFileAttributes&FILE_ATTRIBUTE_REPARSE_POINT)&&!!(f.dwFileAttributes&FILE_ATTRIBUTE_DIRECTORY)==directory;}
/* Keep the exact main/canonical path for identity checks. Only the Win32 disk
 * call representation gets the extended drive prefix; no UNC/device/pipe path
 * can enter this helper and no global long-path setting is required. */
static LPCWSTR disk_path(LPCWSTR value,WCHAR output[32768]){size_t n=wcslen(value);if(n<3||n>32760||!((value[0]>=L'A'&&value[0]<=L'Z')||(value[0]>=L'a'&&value[0]<=L'z'))||value[1]!=L':'||value[2]!=L'\\'){SetLastError(ERROR_INVALID_NAME);return NULL;}if(swprintf_s(output,32768,L"\\\\?\\%s",value)<0)return NULL;return output;}
static HANDLE open_disk(LPCWSTR value,DWORD access,DWORD sharing,DWORD creation,DWORD flags){WCHAR output[32768];LPCWSTR file=disk_path(value,output);return file?CreateFileW(file,access,sharing,NULL,creation,flags,NULL):INVALID_HANDLE_VALUE;}
static BOOL marker_matches(LPCWSTR directory,LPCWSTR expected){WCHAR p[32768];if(swprintf_s(p,32768,L"%s\\marker.json",directory)<0)return FALSE;HANDLE h=open_disk(p,GENERIC_READ,FILE_SHARE_READ,OPEN_EXISTING,FILE_FLAG_OPEN_REPARSE_POINT);if(h==INVALID_HANDLE_VALUE)return FALSE;BOOL ok=FALSE;LARGE_INTEGER n;char bytes[65536];WCHAR text[32768];DWORD got;if(regular_handle(h,FALSE)&&GetFileSizeEx(h,&n)&&n.QuadPart>0&&n.QuadPart<sizeof(bytes)&&ReadFile(h,bytes,(DWORD)n.QuadPart,&got,NULL)&&got==n.QuadPart){int size=MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,bytes,got,text,32767);if(size>0){text[size]=0;ok=!wcscmp(expected,text);}}CloseHandle(h);return ok;}
static BOOL is_owned_sid(PSID owner){return owner&&(EqualSid(owner,userSid)||(ownerSid&&EqualSid(owner,ownerSid)));}
static BOOL descriptor(HANDLE h,SE_OBJECT_TYPE kind,PSECURITY_DESCRIPTOR *sd,LPWSTR *text){PSID owner=NULL;DWORD e=GetSecurityInfo(h,kind,OWNER_SECURITY_INFORMATION|GROUP_SECURITY_INFORMATION|DACL_SECURITY_INFORMATION,&owner,NULL,NULL,NULL,sd);if(e){SetLastError(e);return FALSE;}if(!is_owned_sid(owner)){SetLastError(ERROR_INVALID_OWNER);return FALSE;}return ConvertSecurityDescriptorToStringSecurityDescriptorW(*sd,SDDL_REVISION_1,OWNER_SECURITY_INFORMATION|GROUP_SECURITY_INFORMATION|DACL_SECURITY_INFORMATION,text,NULL);}
static BOOL same_descriptor(ACL_LEASE *l,LPCWSTR text){PSECURITY_DESCRIPTOR sd=NULL;LPWSTR s=NULL;BOOL ok=descriptor(l->handle,l->type,&sd,&s);if(ok&&wcscmp(s,text)){SetLastError(ERROR_INVALID_SECURITY_DESCR);ok=FALSE;}if(sd)LocalFree(sd);if(s)LocalFree(s);return ok;}
static BOOL write_backup(DWORD index,LPCWSTR text){WCHAR p[32768];if(swprintf_s(p,32768,L"%s\\acl-%lu.sddl",root,index)<0)return FALSE;HANDLE h=open_disk(p,GENERIC_READ|GENERIC_WRITE,0,CREATE_NEW,FILE_ATTRIBUTE_NORMAL);if(h==INVALID_HANDLE_VALUE)return FALSE;DWORD size=(DWORD)wcslen(text)*2,written=0;BOOL ok=WriteFile(h,text,size,&written,NULL)&&written==size&&FlushFileBuffers(h);if(ok){LARGE_INTEGER zero={0};SetFilePointerEx(h,zero,NULL,FILE_BEGIN);WCHAR *check=HeapAlloc(GetProcessHeap(),0,size);DWORD got;ok=check&&ReadFile(h,check,size,&got,NULL)&&got==size&&!memcmp(check,text,size);if(check)HeapFree(GetProcessHeap(),0,check);}CloseHandle(h);return ok;}
static BOOL set_dacl(ACL_LEASE *l,PSECURITY_DESCRIPTOR sd,const char **stage){
 PACL dacl=NULL;BOOL present,def;SECURITY_DESCRIPTOR_CONTROL c;DWORD rev;
 *stage="restore-descriptor";if(!GetSecurityDescriptorDacl(sd,&present,&dacl,&def)||!present||!dacl||!GetSecurityDescriptorControl(sd,&c,&rev))return FALSE;
 DWORD flags=DACL_SECURITY_INFORMATION|(c&SE_DACL_PROTECTED?PROTECTED_DACL_SECURITY_INFORMATION:UNPROTECTED_DACL_SECURITY_INFORMATION);
 /* First propagate removal of the temporary inheritable grant to children.
  * SetSecurityInfo can convert an old NT4-style DACL to AUTO_INHERITED. That
  * control-bit conversion is not an exact restoration of our saved descriptor. */
 *stage="restore-propagate";DWORD e=SetSecurityInfo(l->handle,l->type,flags,NULL,NULL,dacl,NULL);if(e){SetLastError(e);return FALSE;}
 if(same_descriptor(l,l->oldText))return TRUE;
 *stage="restore-normalization";if(l->type!=SE_FILE_OBJECT)return FALSE;
 PSECURITY_DESCRIPTOR expected=NULL;LPWSTR expectedText=NULL;BOOL normalized=FALSE;
 if(ConvertStringSecurityDescriptorToSecurityDescriptorW(l->oldText,SDDL_REVISION_1,&expected,NULL)
   &&SetSecurityDescriptorControl(expected,SE_DACL_AUTO_INHERITED,SE_DACL_AUTO_INHERITED)
   &&ConvertSecurityDescriptorToStringSecurityDescriptorW(expected,SDDL_REVISION_1,OWNER_SECURITY_INFORMATION|GROUP_SECURITY_INFORMATION|DACL_SECURITY_INFORMATION,&expectedText,NULL))normalized=same_descriptor(l,expectedText);
 if(expected)LocalFree(expected);if(expectedText)LocalFree(expectedText);if(!normalized)return FALSE;
 /* Only that exact normalized post-state may be corrected, on the same held
  * handle. No owner, ACE, order, rights or protection-bit change is accepted.
  * NtSetSecurityObject is the handle-based native setter; DACL-only restores
  * the saved control bits without repeating descendant propagation. */
 typedef NTSTATUS (NTAPI *SET_SD)(HANDLE,SECURITY_INFORMATION,PSECURITY_DESCRIPTOR);
 typedef ULONG (WINAPI *DOS_ERROR)(NTSTATUS);
 SET_SD set=(SET_SD)GetProcAddress(GetModuleHandleW(L"ntdll.dll"),"NtSetSecurityObject");
 DOS_ERROR dos=(DOS_ERROR)GetProcAddress(GetModuleHandleW(L"ntdll.dll"),"RtlNtStatusToDosError");
 *stage="restore-exact-write";if(!set||!dos){SetLastError(ERROR_PROC_NOT_FOUND);return FALSE;}
 NTSTATUS status=set(l->handle,DACL_SECURITY_INFORMATION,sd);if(status){SetLastError(dos(status));return FALSE;}
 *stage="restore-readback";return same_descriptor(l,l->oldText);
}
static BOOL grant(HANDLE h,SE_OBJECT_TYPE kind,LPWSTR path,DWORD mask,DWORD inherit,BOOL protect){
 if(leaseCount>=5)return FALSE;ACL_LEASE *l=&leases[leaseCount++];l->handle=h;l->type=kind;l->path=path;
 phase="acl-backup";if(!descriptor(h,kind,&l->oldSd,&l->oldText)||!write_backup(leaseCount,l->oldText)||!same_descriptor(l,l->oldText))return FALSE;
 PACL old=NULL,changed=NULL;BOOL present,def;if(!GetSecurityDescriptorDacl(l->oldSd,&present,&old,&def)||!present||!old)return FALSE;
 EXPLICIT_ACCESSW entry={0};entry.grfAccessPermissions=mask;entry.grfAccessMode=GRANT_ACCESS;entry.grfInheritance=inherit;entry.Trustee.TrusteeForm=TRUSTEE_IS_SID;entry.Trustee.TrusteeType=TRUSTEE_IS_GROUP;entry.Trustee.ptstrName=logonSid;
 /* Append, preserving every old ACE byte/order. SetEntriesInAcl may reorder. */
 DWORD sidSize=GetLengthSid(logonSid),aceSize=sizeof(ACCESS_ALLOWED_ACE)-sizeof(DWORD)+sidSize,newSize=old->AclSize+aceSize;
 if(newSize>65535)return FALSE;changed=LocalAlloc(LPTR,newSize);if(!changed||!InitializeAcl(changed,newSize,old->AclRevision))goto bad;
 for(DWORD i=0;i<old->AceCount;i++){void *ace;if(!GetAce(old,i,&ace)||!AddAce(changed,old->AclRevision,MAXDWORD,ace,((ACE_HEADER*)ace)->AceSize))goto bad;}
 if(!AddAccessAllowedAceEx(changed,old->AclRevision,inherit,mask,logonSid))goto bad;
 SECURITY_DESCRIPTOR sd;if(!InitializeSecurityDescriptor(&sd,SECURITY_DESCRIPTOR_REVISION)||!SetSecurityDescriptorOwner(&sd,userSid,FALSE)||!SetSecurityDescriptorGroup(&sd,NULL,FALSE)||!SetSecurityDescriptorDacl(&sd,TRUE,changed,FALSE))goto bad;
 /* Set only DACL; owner/group are read back from the actual object. */
 phase="acl-write";DWORD e=SetSecurityInfo(h,kind,DACL_SECURITY_INFORMATION|(protect?PROTECTED_DACL_SECURITY_INFORMATION:0),NULL,NULL,changed,NULL);if(e){SetLastError(e);goto bad;}l->changed=TRUE;
 phase="acl-readback";if(!descriptor(h,kind,&l->newSd,&l->newText))goto bad;PACL actual=NULL;SECURITY_DESCRIPTOR_CONTROL actualControl;DWORD revision;
 if(!GetSecurityDescriptorDacl(l->newSd,&present,&actual,&def)||!present||actual->AceCount!=old->AceCount+1||!GetSecurityDescriptorControl(l->newSd,&actualControl,&revision)||(protect&&!(actualControl&SE_DACL_PROTECTED)))goto bad;
 phase="acl-preserved-aces";DWORD cursor=0;BOOL added=FALSE;
 for(DWORD i=0;i<actual->AceCount;i++){void *a,*b;if(!GetAce(actual,i,&b))goto bad;
   /* Windows makes inherited ACEs explicit when protecting this new owned
    * runtime. Only that provenance bit may change; preserve type, rights,
    * identity, ordering and every other byte. Restore uses the exact old SD. */
   BOOL same=cursor<old->AceCount&&GetAce(old,cursor,&a)&&((ACE_HEADER*)a)->AceSize==((ACE_HEADER*)b)->AceSize
     &&((ACE_HEADER*)a)->AceType==((ACE_HEADER*)b)->AceType
     &&(BYTE)(((ACE_HEADER*)a)->AceFlags&~(protect?INHERITED_ACE:0))==((ACE_HEADER*)b)->AceFlags
     &&!memcmp((BYTE*)a+2,(BYTE*)b+2,((ACE_HEADER*)a)->AceSize-2);
   if(same){cursor++;continue;}
   ACCESS_ALLOWED_ACE *extra=b;if(added||extra->Header.AceType!=ACCESS_ALLOWED_ACE_TYPE||extra->Header.AceFlags!=inherit||extra->Mask!=mask||!EqualSid(&extra->SidStart,logonSid))goto bad;added=TRUE;
 }
 if(cursor!=old->AceCount||!added)goto bad;
 phase="acl-compare";if(!same_descriptor(l,l->newText))goto bad;LocalFree(changed);return TRUE;
bad:if(changed)LocalFree(changed);return FALSE;
}
static BOOL directory_grant(WCHAR *directory,WCHAR *marker,DWORD rights,BOOL protect){HANDLE h=open_disk(directory,READ_CONTROL|WRITE_DAC|FILE_READ_ATTRIBUTES,FILE_SHARE_READ|FILE_SHARE_WRITE,OPEN_EXISTING,FILE_FLAG_BACKUP_SEMANTICS|FILE_FLAG_OPEN_REPARSE_POINT);if(h==INVALID_HANDLE_VALUE)return FALSE;phase="acl-directory-identity";if(!regular_handle(h,TRUE)||!canonical(h,directory)||(marker&&!marker_matches(directory,marker))){CloseHandle(h);SetLastError(ERROR_INVALID_DATA);return FALSE;}return grant(h,SE_FILE_OBJECT,directory,rights,OBJECT_INHERIT_ACE|CONTAINER_INHERIT_ACE,protect);}
static BOOL pipe_grant(WCHAR *name){if(!*name)return TRUE;phase="pipe-name";if(wcsncmp(name,L"\\\\.\\pipe\\closure-agy-bridge-",wcslen(L"\\\\.\\pipe\\closure-agy-bridge-"))){SetLastError(ERROR_INVALID_NAME);return FALSE;}phase="pipe-open";HANDLE h=CreateFileW(name,0x60080,0,NULL,OPEN_EXISTING,FILE_FLAG_OVERLAPPED,NULL);if(h==INVALID_HANDLE_VALUE)return FALSE;phase="pipe-owner";ULONG server;if(GetFileType(h)!=FILE_TYPE_PIPE||!GetNamedPipeServerProcessId(h,&server)||server!=mainPid){CloseHandle(h);SetLastError(ERROR_INVALID_OWNER);return FALSE;}return grant(h,SE_KERNEL_OBJECT,NULL,0x12019f,0,FALSE);}
static BOOL restore(void){BOOL ok=TRUE;for(DWORD i=leaseCount;i>0;i--){ACL_LEASE *l=&leases[i-1];if(l->changed){const char *step="restore-cas";if(!l->newText||!same_descriptor(l,l->newText)||!set_dacl(l,l->oldSd,&step)||!same_descriptor(l,l->oldText)){DWORD error=GetLastError();char diagnostic[192];sprintf_s(diagnostic,sizeof(diagnostic),"{\"type\":\"restore-failed\",\"lease\":%lu,\"stage\":\"%s\",\"win32\":%lu}\n",i,step,error?error:ERROR_INVALID_SECURITY_DESCR);send_text(diagnostic);ok=FALSE;}else l->changed=FALSE;}if(l->handle&&l->handle!=INVALID_HANDLE_VALUE)CloseHandle(l->handle);if(l->oldSd)LocalFree(l->oldSd);if(l->newSd)LocalFree(l->newSd);if(l->oldText)LocalFree(l->oldText);if(l->newText)LocalFree(l->newText);}return ok;}
static DWORD WINAPI commands(LPVOID ignored){(void)ignored;BYTE c;DWORD n,available;while(!InterlockedCompareExchange(&stopFlag,0,0)){if(!PeekNamedPipe(control,NULL,0,NULL,&available,NULL)){InterlockedExchange(&abortFlag,1);return 0;}if(!available){Sleep(10);continue;}if(!ReadFile(control,&c,1,&n,NULL)||n!=1){InterlockedExchange(&abortFlag,1);return 0;}if(c=='R'&&!InterlockedCompareExchange(&resumeFlag,1,0))continue;InterlockedExchange(&abortFlag,1);return 0;}return 0;}
static BOOL file_sha256(HANDLE file,char hex[65]){BCRYPT_ALG_HANDLE algorithm=NULL;BCRYPT_HASH_HANDLE hash=NULL;BYTE digest[32],*buffer=NULL;BOOL ok=FALSE;if(BCryptOpenAlgorithmProvider(&algorithm,BCRYPT_SHA256_ALGORITHM,NULL,0)<0||BCryptCreateHash(algorithm,&hash,NULL,0,NULL,0,0)<0)goto finish;buffer=HeapAlloc(GetProcessHeap(),0,1024*1024);if(!buffer)goto finish;LARGE_INTEGER zero={0};if(!SetFilePointerEx(file,zero,NULL,FILE_BEGIN))goto finish;for(;;){DWORD got;if(!ReadFile(file,buffer,1024*1024,&got,NULL))goto finish;if(!got)break;if(BCryptHashData(hash,buffer,got,0)<0)goto finish;}if(BCryptFinishHash(hash,digest,32,0)<0)goto finish;for(int i=0;i<32;i++)sprintf_s(hex+i*2,3,"%02x",digest[i]);ok=TRUE;finish:if(buffer)HeapFree(GetProcessHeap(),0,buffer);if(hash)BCryptDestroyHash(hash);if(algorithm)BCryptCloseAlgorithmProvider(algorithm,0);return ok;}
static BOOL token_proof(HANDLE token){TOKEN_USER *u=info(token,TokenUser);TOKEN_OWNER *o=info(token,TokenOwner);TOKEN_PRIVILEGES *p=info(token,TokenPrivileges);TOKEN_GROUPS *g=info(token,TokenGroups);BYTE adminSid[SECURITY_MAX_SID_SIZE]={0},localAdminSid[SECURITY_MAX_SID_SIZE]={0};DWORD adminSize=sizeof(adminSid),localAdminSize=sizeof(localAdminSid);BOOL ok=u&&o&&o->Owner&&p&&g&&(u->User.Attributes&SE_GROUP_USE_FOR_DENY_ONLY)&&!(u->User.Attributes&SE_GROUP_ENABLED)&&EqualSid(u->User.Sid,userSid)&&EqualSid(o->Owner,userSid)&&CreateWellKnownSid(WinBuiltinAdministratorsSid,NULL,adminSid,&adminSize)&&CreateWellKnownSid(WinLocalAccountAndAdministratorSid,NULL,localAdminSid,&localAdminSize);LUID change={0};if(ok&&!LookupPrivilegeValueW(NULL,SE_CHANGE_NOTIFY_NAME,&change))ok=FALSE;if(ok&&p)for(DWORD i=0;i<p->PrivilegeCount;i++)if(p->Privileges[i].Luid.HighPart!=change.HighPart||p->Privileges[i].Luid.LowPart!=change.LowPart)ok=FALSE;BOOL found=FALSE;if(ok&&g)for(DWORD i=0;i<g->GroupCount;i++){DWORD a=g->Groups[i].Attributes;PSID sid=g->Groups[i].Sid;if(EqualSid(sid,logonSid)&&(a&SE_GROUP_ENABLED)&&!(a&SE_GROUP_USE_FOR_DENY_ONLY))found=TRUE;if((a&SE_GROUP_LOGON_ID)!=SE_GROUP_LOGON_ID&&!(a&SE_GROUP_INTEGRITY)&&!(a&SE_GROUP_INTEGRITY_ENABLED)&&((ownerSid&&!EqualSid(ownerSid,userSid)&&EqualSid(sid,ownerSid))||(a&SE_GROUP_OWNER)||EqualSid(sid,adminSid)||EqualSid(sid,localAdminSid))&&(!(a&SE_GROUP_USE_FOR_DENY_ONLY)||(a&SE_GROUP_ENABLED)))ok=FALSE;}if(u)HeapFree(GetProcessHeap(),0,u);if(o)HeapFree(GetProcessHeap(),0,o);if(p)HeapFree(GetProcessHeap(),0,p);if(g)HeapFree(GetProcessHeap(),0,g);return ok&&found;}
static BOOL access_allowed(HANDLE file,HANDLE token,DWORD requested,BOOL *allowed){
 PSECURITY_DESCRIPTOR sd=NULL;HANDLE impersonation=NULL;BOOL result=FALSE;DWORD error=GetSecurityInfo(file,SE_FILE_OBJECT,OWNER_SECURITY_INFORMATION|GROUP_SECURITY_INFORMATION|DACL_SECURITY_INFORMATION,NULL,NULL,NULL,NULL,&sd);
 if(error){SetLastError(error);return FALSE;}if(!DuplicateToken(token,SecurityImpersonation,&impersonation))goto finish;
 GENERIC_MAPPING mapping={FILE_GENERIC_READ,FILE_GENERIC_WRITE,FILE_GENERIC_EXECUTE,FILE_ALL_ACCESS};MapGenericMask(&requested,&mapping);
 BYTE privileges[1024];DWORD length=sizeof(privileges),granted=0;*allowed=FALSE;
 result=AccessCheck(sd,impersonation,requested,&mapping,(PRIVILEGE_SET*)privileges,&length,&granted,allowed);
finish:if(impersonation)CloseHandle(impersonation);if(sd)LocalFree(sd);return result;
}
static BOOL runtime_readonly(HANDLE token,WCHAR *directory){
 WCHAR search[32768],file[32768];if(swprintf_s(search,32768,L"%s\\*",directory)<0)return FALSE;
 WCHAR extendedSearch[32768];LPCWSTR osSearch=disk_path(search,extendedSearch);if(!osSearch)return FALSE;
 WIN32_FIND_DATAW item;HANDLE find=FindFirstFileW(osSearch,&item);if(find==INVALID_HANDLE_VALUE)return FALSE;BOOL ok=TRUE;DWORD count=0;
 do{if(!wcscmp(item.cFileName,L".")||!wcscmp(item.cFileName,L".."))continue;
  if(++count>17||item.dwFileAttributes&(FILE_ATTRIBUTE_DIRECTORY|FILE_ATTRIBUTE_REPARSE_POINT)||swprintf_s(file,32768,L"%s\\%s",directory,item.cFileName)<0){ok=FALSE;break;}
  HANDLE h=open_disk(file,READ_CONTROL|FILE_READ_ATTRIBUTES,FILE_SHARE_READ|FILE_SHARE_WRITE,OPEN_EXISTING,FILE_FLAG_OPEN_REPARSE_POINT);if(h==INVALID_HANDLE_VALUE){ok=FALSE;break;}
  BOOL allowed=FALSE;if(!regular_handle(h,FALSE)||!access_allowed(h,token,FILE_GENERIC_READ|FILE_GENERIC_EXECUTE,&allowed)||!allowed)ok=FALSE;
  DWORD writes[]={FILE_WRITE_DATA,FILE_APPEND_DATA,FILE_WRITE_EA,FILE_WRITE_ATTRIBUTES,DELETE,WRITE_DAC,WRITE_OWNER};
  for(DWORD i=0;ok&&i<sizeof(writes)/sizeof(writes[0]);i++)if(!access_allowed(h,token,writes[i],&allowed)||allowed)ok=FALSE;
  CloseHandle(h);if(!ok)break;
 }while(FindNextFileW(find,&item));FindClose(find);if(!ok||!count){SetLastError(ERROR_ACCESS_DENIED);return FALSE;}return TRUE;
}
/* Separate main-only readonly attestation. No child, ACL, credential operation,
 * content read or arbitrary execution exists in this branch. */
static int attributes_only(WCHAR *expectedNonce){
 DWORD count=0;if(!read_exact(&deadline,8))return 95;WCHAR *received=read_string(64);
 if(!received||wcscmp(received,expectedNonce)||!read_exact(&count,4)||count<1||count>48||!live()||deadline-now_ms()>3600000)return 96;
 char result[8192];size_t used=0;used+=(size_t)sprintf_s(result,sizeof(result),"{\"type\":\"attributes\",\"items\":[");
 for(DWORD i=0;i<count;i++){
  WCHAR *file=read_string(32760);if(!file||wcslen(file)<3||!((file[0]>=L'A'&&file[0]<=L'Z')||(file[0]>=L'a'&&file[0]<=L'z'))||file[1]!=L':'||file[2]!=L'\\'||!live())return 97;
  WCHAR extended[32768];LPCWSTR osFile=disk_path(file,extended);if(!osFile)return 97;
  DWORD value=GetFileAttributesW(osFile),error=value==INVALID_FILE_ATTRIBUTES?GetLastError():0;HeapFree(GetProcessHeap(),0,file);
  int n=sprintf_s(result+used,sizeof(result)-used,"%s{\"attributes\":%lu,\"error\":%lu}",i?",":"",value,error);if(n<0)return 98;used+=(size_t)n;
 }
 if(!live()||sprintf_s(result+used,sizeof(result)-used,"]}\n")<0)return 99;
 DWORD size=(DWORD)strlen(result),sent=0;if(!WriteFile(GetStdHandle(STD_OUTPUT_HANDLE),result,size,&sent,NULL)||sent!=size)return 99;
 return 0;
}
/* Main-only creation, not an ACL setter. Existing paths are never adopted or
 * changed. No child, credential, network or arbitrary destination exists. */
static int initialize_runtime(WCHAR *expectedNonce){
 WCHAR *received=NULL,*home=NULL,*homeMarker=NULL,bridge[32768],directory[32768],extended[32768];
 HANDLE token=NULL,homeHandle=INVALID_HANDLE_VALUE,bridgeHandle=INVALID_HANDLE_VALUE,createdHandle=INVALID_HANDLE_VALUE;
 TOKEN_USER *user=NULL;TOKEN_OWNER *tokOwner=NULL;PSECURITY_DESCRIPTOR readback=NULL;LPWSTR text=NULL;PACL acl=NULL;BOOL created=FALSE,success=FALSE;DWORD error=0;
 if(!read_exact(&deadline,8)||(received=read_string(64))==NULL||wcscmp(received,expectedNonce)||(home=read_string(32760))==NULL||(homeMarker=read_string(32760))==NULL||!live()||deadline-now_ms()>3600000)goto finish;
 if(swprintf_s(bridge,32768,L"%s\\bridge",home)<0||swprintf_s(directory,32768,L"%s\\runtime",bridge)<0||!marker_matches(home,homeMarker))goto finish;
 if(!OpenProcessToken(GetCurrentProcess(),TOKEN_QUERY,&token)||(user=info(token,TokenUser))==NULL||(tokOwner=info(token,TokenOwner))==NULL||!tokOwner->Owner)goto finish;userSid=user->User.Sid;ownerSid=tokOwner->Owner;
 homeHandle=open_disk(home,READ_CONTROL|FILE_READ_ATTRIBUTES,FILE_SHARE_READ|FILE_SHARE_WRITE,OPEN_EXISTING,FILE_FLAG_BACKUP_SEMANTICS|FILE_FLAG_OPEN_REPARSE_POINT);
 bridgeHandle=open_disk(bridge,READ_CONTROL|FILE_READ_ATTRIBUTES,FILE_SHARE_READ|FILE_SHARE_WRITE,OPEN_EXISTING,FILE_FLAG_BACKUP_SEMANTICS|FILE_FLAG_OPEN_REPARSE_POINT);
 if(homeHandle==INVALID_HANDLE_VALUE||bridgeHandle==INVALID_HANDLE_VALUE||!regular_handle(homeHandle,TRUE)||!regular_handle(bridgeHandle,TRUE)||!canonical(homeHandle,home)||!canonical(bridgeHandle,bridge))goto finish;
 /* Ownership is checked through both still-held parent handles. */
 PSECURITY_DESCRIPTOR parentSd=NULL;LPWSTR parentText=NULL;
 if(!descriptor(homeHandle,SE_FILE_OBJECT,&parentSd,&parentText))goto finish;LocalFree(parentSd);LocalFree(parentText);parentSd=NULL;parentText=NULL;
 if(!descriptor(bridgeHandle,SE_FILE_OBJECT,&parentSd,&parentText))goto finish;LocalFree(parentSd);LocalFree(parentText);
 LPCWSTR osDirectory=disk_path(directory,extended);if(!osDirectory)goto finish;
 DWORD attributes=GetFileAttributesW(osDirectory);if(attributes!=INVALID_FILE_ATTRIBUTES){SetLastError(ERROR_ALREADY_EXISTS);goto finish;}
 if(GetLastError()!=ERROR_FILE_NOT_FOUND&&GetLastError()!=ERROR_PATH_NOT_FOUND)goto finish;
 BYTE systemSid[SECURITY_MAX_SID_SIZE];DWORD systemSize=sizeof(systemSid);if(!CreateWellKnownSid(WinLocalSystemSid,NULL,systemSid,&systemSize))goto finish;
 DWORD aclSize=sizeof(ACL)+2*(sizeof(ACCESS_ALLOWED_ACE)-sizeof(DWORD))+GetLengthSid(userSid)+GetLengthSid(systemSid);acl=LocalAlloc(LPTR,aclSize);
 if(!acl||!InitializeAcl(acl,aclSize,ACL_REVISION)||!AddAccessAllowedAceEx(acl,ACL_REVISION,OBJECT_INHERIT_ACE|CONTAINER_INHERIT_ACE,FILE_ALL_ACCESS,userSid)||!AddAccessAllowedAceEx(acl,ACL_REVISION,OBJECT_INHERIT_ACE|CONTAINER_INHERIT_ACE,FILE_ALL_ACCESS,systemSid))goto finish;
 /* Canonical Windows inherited-state bit, not an inherited ACE or access
  * grant. Parent ACL propagation then cannot change the lease's control bits. */
 SECURITY_DESCRIPTOR_CONTROL privateFlags=SE_DACL_PROTECTED|SE_DACL_AUTO_INHERITED;
 SECURITY_DESCRIPTOR initial;if(!InitializeSecurityDescriptor(&initial,SECURITY_DESCRIPTOR_REVISION)||!SetSecurityDescriptorOwner(&initial,userSid,FALSE)||!SetSecurityDescriptorDacl(&initial,TRUE,acl,FALSE)||!SetSecurityDescriptorControl(&initial,privateFlags,privateFlags))goto finish;
 SECURITY_ATTRIBUTES security={sizeof(security),&initial,FALSE};if(!live()||!CreateDirectoryW(osDirectory,&security))goto finish;created=TRUE;
 createdHandle=open_disk(directory,READ_CONTROL|WRITE_DAC|FILE_READ_ATTRIBUTES,FILE_SHARE_READ|FILE_SHARE_WRITE,OPEN_EXISTING,FILE_FLAG_BACKUP_SEMANTICS|FILE_FLAG_OPEN_REPARSE_POINT);
 if(createdHandle==INVALID_HANDLE_VALUE||!regular_handle(createdHandle,TRUE)||!canonical(createdHandle,directory)||!descriptor(createdHandle,SE_FILE_OBJECT,&readback,&text))goto finish;
 BOOL present,def;PACL actual=NULL;SECURITY_DESCRIPTOR_CONTROL flags;DWORD revision;
 if(!GetSecurityDescriptorControl(readback,&flags,&revision)||!(flags&SE_DACL_PROTECTED)||!GetSecurityDescriptorDacl(readback,&present,&actual,&def)||!present||actual->AceCount!=2)goto finish;
 for(DWORD i=0;i<2;i++){ACCESS_ALLOWED_ACE *ace;if(!GetAce(actual,i,(void**)&ace)||ace->Header.AceType!=ACCESS_ALLOWED_ACE_TYPE||ace->Header.AceFlags!=(OBJECT_INHERIT_ACE|CONTAINER_INHERIT_ACE)||ace->Mask!=FILE_ALL_ACCESS||!EqualSid(&ace->SidStart,i?systemSid:userSid))goto finish;}
 WCHAR search[32768],extendedSearch[32768];if(swprintf_s(search,32768,L"%s\\*",directory)<0)goto finish;
 LPCWSTR osSearch=disk_path(search,extendedSearch);if(!osSearch)goto finish;WIN32_FIND_DATAW item;HANDLE find=FindFirstFileW(osSearch,&item);if(find==INVALID_HANDLE_VALUE)goto finish;
 BOOL empty=TRUE;do{if(wcscmp(item.cFileName,L".")&&wcscmp(item.cFileName,L".."))empty=FALSE;}while(FindNextFileW(find,&item));DWORD findError=GetLastError();CloseHandle(find);if(!empty||findError!=ERROR_NO_MORE_FILES)goto finish;
 BY_HANDLE_FILE_INFORMATION file;if(!GetFileInformationByHandle(createdHandle,&file)||!live()||!marker_matches(home,homeMarker)||!canonical(homeHandle,home)||!canonical(bridgeHandle,bridge))goto finish;
 /* CreateDirectory can discard AUTO_INHERITED. Only after exact private ACE,
  * empty, owner/handle and parent proofs, canonicalize this newly created
  * object using the same private ACL. There is never an AU-writable interval.
  * SetSecurityInfo applies the current automatic-inheritance model. */
 ACL_LEASE own={0};own.handle=createdHandle;own.type=SE_FILE_OBJECT;
 if(!same_descriptor(&own,text)||SetSecurityInfo(createdHandle,SE_FILE_OBJECT,DACL_SECURITY_INFORMATION|PROTECTED_DACL_SECURITY_INFORMATION,NULL,NULL,acl,NULL)!=ERROR_SUCCESS)goto finish;
 LocalFree(readback);readback=NULL;LocalFree(text);text=NULL;
 if(!descriptor(createdHandle,SE_FILE_OBJECT,&readback,&text)||!GetSecurityDescriptorControl(readback,&flags,&revision)||(flags&privateFlags)!=privateFlags||!GetSecurityDescriptorDacl(readback,&present,&actual,&def)||!present||actual->AceCount!=2)goto finish;
 for(DWORD i=0;i<2;i++){void *expected,*observed;if(!GetAce(acl,i,&expected)||!GetAce(actual,i,&observed)||((ACE_HEADER*)expected)->AceSize!=((ACE_HEADER*)observed)->AceSize||memcmp(expected,observed,((ACE_HEADER*)expected)->AceSize))goto finish;}
 BY_HANDLE_FILE_INFORMATION after;if(!GetFileInformationByHandle(createdHandle,&after)||after.dwVolumeSerialNumber!=file.dwVolumeSerialNumber||after.nFileIndexLow!=file.nFileIndexLow||after.nFileIndexHigh!=file.nFileIndexHigh||memcmp(&after.ftCreationTime,&file.ftCreationTime,sizeof(FILETIME))||!live())goto finish;
 char sd[2048],result[3072];if(!WideCharToMultiByte(CP_UTF8,WC_ERR_INVALID_CHARS,text,-1,sd,sizeof(sd),NULL,NULL))goto finish;
 ULARGE_INTEGER ino,birth;ino.LowPart=file.nFileIndexLow;ino.HighPart=file.nFileIndexHigh;birth.LowPart=file.ftCreationTime.dwLowDateTime;birth.HighPart=file.ftCreationTime.dwHighDateTime;
 int count=sprintf_s(result,sizeof(result),"{\"type\":\"runtime-created\",\"created\":true,\"empty\":true,\"protected\":true,\"userSystemOnly\":true,\"dev\":\"%lu\",\"ino\":\"%llu\",\"birth\":\"%llu\",\"descriptor\":\"%s\"}\n",file.dwVolumeSerialNumber,ino.QuadPart,birth.QuadPart,sd);DWORD sent;
 if(count<1||!WriteFile(GetStdHandle(STD_OUTPUT_HANDLE),result,(DWORD)count,&sent,NULL)||sent!=(DWORD)count)goto finish;success=TRUE;
finish:
 error=success?0:GetLastError();if(!success){char failure[128];sprintf_s(failure,sizeof(failure),"{\"type\":\"runtime-create-failed\",\"created\":%s,\"win32\":%lu}\n",created?"true":"false",error);DWORD failureSent;WriteFile(GetStdHandle(STD_OUTPUT_HANDLE),failure,(DWORD)strlen(failure),&failureSent,NULL);}
 if(createdHandle!=INVALID_HANDLE_VALUE)CloseHandle(createdHandle);if(bridgeHandle!=INVALID_HANDLE_VALUE)CloseHandle(bridgeHandle);if(homeHandle!=INVALID_HANDLE_VALUE)CloseHandle(homeHandle);if(token)CloseHandle(token);if(tokOwner)HeapFree(GetProcessHeap(),0,tokOwner);if(user)HeapFree(GetProcessHeap(),0,user);if(readback)LocalFree(readback);if(text)LocalFree(text);if(acl)LocalFree(acl);
 return success?0:100;
}
int wmain(int argc,WCHAR **argv){
 HANDLE self=NULL,restricted=NULL,childToken=NULL,job=NULL,commandThread=NULL,exeLock=NULL,scriptLock=NULL,stdio[3]={NULL};PROCESS_INFORMATION child={0};DWORD error=0,stage=0,exitCode=ERROR_PROCESS_ABORTED;BOOL ok=FALSE,resumed=FALSE;TOKEN_USER *u=NULL;TOKEN_OWNER *o=NULL;TOKEN_GROUPS *g=NULL;
 BOOL attributes=argc==3&&!wcscmp(argv[1],L"--attributes"),initialize=argc==3&&!wcscmp(argv[1],L"--initialize-runtime");
 if(argc!=3||wcslen(argv[2])!=64||(!attributes&&!initialize&&wcsncmp(argv[1],L"\\\\.\\pipe\\closure-agy-control-",wcslen(L"\\\\.\\pipe\\closure-agy-control-"))))return 90;
 typedef NTSTATUS (NTAPI *QUERY)(HANDLE,PROCESSINFOCLASS,PVOID,ULONG,PULONG);QUERY query=(QUERY)GetProcAddress(GetModuleHandleW(L"ntdll.dll"),"NtQueryInformationProcess");PROCESS_BASIC_INFORMATION basic;ULONG size;if(!query||query(GetCurrentProcess(),ProcessBasicInformation,&basic,sizeof(basic),&size))return 91;mainPid=(DWORD)(ULONG_PTR)basic.Reserved3;
 parent=OpenProcess(SYNCHRONIZE|PROCESS_QUERY_LIMITED_INFORMATION,FALSE,mainPid);if(!parent)return 92;
 if(attributes){control=GetStdHandle(STD_INPUT_HANDLE);char header[8];int result=(!read_exact(header,8)||memcmp(header,"AGYA0001",8))?95:attributes_only(argv[2]);CloseHandle(parent);return result;}
 if(initialize){control=GetStdHandle(STD_INPUT_HANDLE);char header[8];int result=(!read_exact(header,8)||memcmp(header,"AGYI0001",8))?95:initialize_runtime(argv[2]);CloseHandle(parent);return result;}
 control=CreateFileW(argv[1],GENERIC_READ|GENERIC_WRITE,0,NULL,OPEN_EXISTING,0,NULL);if(control==INVALID_HANDLE_VALUE)return 93;ULONG server;if(!GetNamedPipeServerProcessId(control,&server)||server!=mainPid)return 94;
 DWORD mode=0;char magic[8];if(!read_exact(magic,8))goto done;
 if(memcmp(magic,"AGYL0002",8)||!read_exact(&deadline,8)||!read_exact(&mode,4)||mode>2)goto done;
  /* Only generation mode 0 accepts the explicit no-deadline sentinel.
   * Its token/ACL/suspended-child setup still has an independent finite wait. */
  BOOL generationWithoutDeadline=deadline==0;if(generationWithoutDeadline){if(mode!=0)goto done;deadline=now_ms()+60000;}
 nonce=read_string(64);root=read_string(32760);WCHAR *rootMarker=read_string(32760),*exe=read_string(32760),*cwd=read_string(32760),*home=read_string(32760),*homeMarker=read_string(32760),*cwdMarker=read_string(32760),*pipe=read_string(256),*runtime=read_string(32760),*runtimeMarker=read_string(32760),*command=read_string(32760);
 DWORD envSize;if(!nonce||wcscmp(nonce,argv[2])||!root||!rootMarker||!exe||!cwd||!home||!homeMarker||!cwdMarker||!pipe||!runtime||!runtimeMarker||!command||!read_exact(&envSize,4)||envSize<2||envSize>65536)goto done;
 WCHAR *environment=HeapAlloc(GetProcessHeap(),HEAP_ZERO_MEMORY,envSize*2);if(!environment||!read_exact(environment,envSize*2)||environment[envSize-1]||environment[envSize-2])goto done;
 phase="owner";if(!live()||deadline-now_ms()>3600000||!marker_matches(root,rootMarker)||!marker_matches(home,homeMarker)||!marker_matches(cwd,cwdMarker))goto done;
 phase="token";if(!OpenProcessToken(GetCurrentProcess(),TOKEN_DUPLICATE|TOKEN_QUERY|TOKEN_ASSIGN_PRIMARY|TOKEN_ADJUST_DEFAULT,&self))goto done;u=info(self,TokenUser);o=info(self,TokenOwner);g=info(self,TokenGroups);if(!u||!o||!o->Owner||!g)goto done;userSid=u->User.Sid;ownerSid=o->Owner;
 for(DWORD i=0;i<g->GroupCount;i++)if((g->Groups[i].Attributes&SE_GROUP_LOGON_ID)==SE_GROUP_LOGON_ID&&(g->Groups[i].Attributes&SE_GROUP_ENABLED)&&!(g->Groups[i].Attributes&SE_GROUP_USE_FOR_DENY_ONLY)){if(logonSid)goto done;logonSid=g->Groups[i].Sid;}
 if(!logonSid||!ClosureCreateBoundaryToken(self,&restricted,&stage)||!token_proof(restricted))goto done;
 WCHAR expectedRuntime[32768];if(swprintf_s(expectedRuntime,32768,L"%s\\bridge\\runtime",home)<0)goto done;
 phase="runtime-owner";if((*runtime&&(_wcsicmp(runtime,expectedRuntime)||!marker_matches(runtime,runtimeMarker)))||(mode==1&&(!*runtime||*pipe))||(mode==2&&(!*runtime||!*pipe)))goto done;
 /* Protect the runtime before HOME's inheritable Modify grant. Reverse-order
  * restore later restores the parent first and runtime last, by exact SD. */
 phase="acl";if(!directory_grant(root,rootMarker,0x1200a9,FALSE)||(*runtime&&!directory_grant(runtime,runtimeMarker,0x1200a9,TRUE))||!directory_grant(home,homeMarker,0x1301bf,FALSE)||(_wcsicmp(home,cwd)&&!directory_grant(cwd,cwdMarker,0x1301bf,FALSE))||!pipe_grant(pipe))goto done;
 phase="runtime-rx";if(*runtime&&!runtime_readonly(restricted,runtime))goto done;
 phase="image";exeLock=open_disk(exe,GENERIC_READ,FILE_SHARE_READ,OPEN_EXISTING,FILE_FLAG_OPEN_REPARSE_POINT);if(exeLock==INVALID_HANDLE_VALUE||!regular_handle(exeLock,FALSE)||!canonical(exeLock,exe))goto done;
 /* Execution copy is confined to this fresh owned root; selected source is
  * separately rechecked by main before resume and every sensitive release. */
 if(mode==0){size=(ULONG)wcslen(root);if(_wcsnicmp(root,exe,size)||exe[size]!=L'\\')goto done;}
 else{WCHAR expected[32768];if(swprintf_s(expected,32768,L"%s\\closure-runtime.exe",runtime)<0||_wcsicmp(expected,exe))goto done;
  /* Both main-only modes have a closed entry; caller command is never used. */
  command=HeapAlloc(GetProcessHeap(),HEAP_ZERO_MEMORY,65536);if(!command)goto done;
  if(mode==1){if(swprintf_s(command,32768,L"\"%s\" -e \"process.stdin.once('data',b=>{if(b.toString()!=='CLOSURE_AGY_SMOKE\\n')process.exit(7);process.stdout.write('CLOSURE_AGY_NODE_SMOKE\\n');process.stderr.write('CLOSURE_AGY_NODE_STDERR\\n')})\"",exe)<0)goto done;}
  else{WCHAR script[32768];if(swprintf_s(script,32768,L"%s\\bridge\\mcpServer.mjs",home)<0)goto done;
   scriptLock=open_disk(script,GENERIC_READ,FILE_SHARE_READ,OPEN_EXISTING,FILE_FLAG_OPEN_REPARSE_POINT);if(scriptLock==INVALID_HANDLE_VALUE||!regular_handle(scriptLock,FALSE)||!canonical(scriptLock,script))goto done;
   LARGE_INTEGER scriptSize;if(!GetFileSizeEx(scriptLock,&scriptSize)||scriptSize.QuadPart<1||scriptSize.QuadPart>1024*1024||swprintf_s(command,32768,L"\"%s\" \"%s\"",exe,script)<0)goto done;
  }
 }
 phase="spawn";for(DWORD i=0;i<3;i++)if(!DuplicateHandle(GetCurrentProcess(),GetStdHandle(i==0?STD_INPUT_HANDLE:i==1?STD_OUTPUT_HANDLE:STD_ERROR_HANDLE),GetCurrentProcess(),&stdio[i],0,TRUE,DUPLICATE_SAME_ACCESS))goto done;
 WCHAR extendedExe[32768];LPCWSTR osExe=disk_path(exe,extendedExe);if(!osExe)goto done;
 if(!live()||!ClosureCreateSuspendedJobChild(restricted,osExe,command,environment,cwd,stdio[0],stdio[1],stdio[2],&child,&job,&stage))goto done;
 if(!OpenProcessToken(child.hProcess,TOKEN_QUERY,&childToken)||!token_proof(childToken))goto done;
 WCHAR actual[32768];DWORD actualSize=32768;BOOL member=FALSE;PROCESS_BASIC_INFORMATION cb;if(!QueryFullProcessImageNameW(child.hProcess,0,actual,&actualSize)||_wcsicmp(actual,exe)||query(child.hProcess,ProcessBasicInformation,&cb,sizeof(cb),&size)||(DWORD)(ULONG_PTR)cb.Reserved3!=GetCurrentProcessId()||!IsProcessInJob(child.hProcess,job,&member)||!member)goto done;
 char copyDigest[65];if(!file_sha256(exeLock,copyDigest))goto done;FILETIME birth,e,k,t;if(!GetProcessTimes(child.hProcess,&birth,&e,&k,&t))goto done;ULARGE_INTEGER b;b.LowPart=birth.dwLowDateTime;b.HighPart=birth.dwHighDateTime;char message[512];sprintf_s(message,sizeof(message),"{\"type\":\"ready\",\"pid\":%lu,\"parentPid\":%lu,\"birth\":\"%llu\",\"denyOnly\":true,\"job\":true,\"privileges\":\"change-notify-only\",\"runtimeRx\":%s,\"copySha256\":\"%s\"}\n",child.dwProcessId,GetCurrentProcessId(),b.QuadPart,*runtime?"true":"false",copyDigest);if(!send_text(message))goto done;
  commandThread=CreateThread(NULL,0,commands,NULL,0,NULL);if(!commandThread)goto done;phase="resume";while(!resumeFlag){if(!live())goto done;Sleep(10);}if(!live()||!marker_matches(root,rootMarker)||!marker_matches(home,homeMarker)||!marker_matches(cwd,cwdMarker)||ResumeThread(child.hThread)!=1)goto done;resumed=TRUE;if(generationWithoutDeadline)deadline=0;
 phase="running";while(WaitForSingleObject(child.hProcess,20)==WAIT_TIMEOUT)if(!live())goto done;if(!GetExitCodeProcess(child.hProcess,&exitCode))goto done;ok=TRUE;
done:
 error=ok?0:GetLastError();if(!error&&!ok)error=ERROR_INVALID_DATA;
 /* Closing the sole job kills all remaining descendants. Query the Job until
  * it is empty before closing it, so descendants and EOF are an actual proof. */
 BOOL jobEmpty=TRUE;if(job){TerminateJobObject(job,ERROR_PROCESS_ABORTED);ULONGLONG cleanup=now_ms()+5000;JOBOBJECT_BASIC_ACCOUNTING_INFORMATION a;for(;;){if(!QueryInformationJobObject(job,JobObjectBasicAccountingInformation,&a,sizeof(a),NULL)){jobEmpty=FALSE;break;}if(!a.ActiveProcesses)break;if(now_ms()>=cleanup){jobEmpty=FALSE;break;}Sleep(10);}CloseHandle(job);}else if(child.hProcess){TerminateProcess(child.hProcess,ERROR_PROCESS_ABORTED);jobEmpty=WaitForSingleObject(child.hProcess,5000)==WAIT_OBJECT_0;}
 BOOL restored=restore();char final[512];sprintf_s(final,sizeof(final),"{\"type\":\"closed\",\"ok\":%s,\"stage\":\"%s\",\"win32\":%lu,\"childExit\":%lu,\"resumed\":%s,\"jobEmpty\":%s,\"restored\":%s}\n",ok&&restored&&jobEmpty?"true":"false",phase,error,exitCode,resumed?"true":"false",jobEmpty?"true":"false",restored?"true":"false");if(control&&control!=INVALID_HANDLE_VALUE)send_text(final);
 if(commandThread){InterlockedExchange(&stopFlag,1);WaitForSingleObject(commandThread,5000);CloseHandle(commandThread);}if(control&&control!=INVALID_HANDLE_VALUE)CloseHandle(control);for(DWORD i=0;i<3;i++)if(stdio[i])CloseHandle(stdio[i]);if(exeLock&&exeLock!=INVALID_HANDLE_VALUE)CloseHandle(exeLock);if(scriptLock&&scriptLock!=INVALID_HANDLE_VALUE)CloseHandle(scriptLock);if(childToken)CloseHandle(childToken);if(child.hThread)CloseHandle(child.hThread);if(child.hProcess)CloseHandle(child.hProcess);if(restricted)CloseHandle(restricted);if(self)CloseHandle(self);if(o)HeapFree(GetProcessHeap(),0,o);if(u)HeapFree(GetProcessHeap(),0,u);if(g)HeapFree(GetProcessHeap(),0,g);if(parent)CloseHandle(parent);return ok&&restored&&jobEmpty?0:1;
}
